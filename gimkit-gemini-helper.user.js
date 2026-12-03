// ==UserScript==
// @name         Gimkit Gemini Auto-Solver + Auto-Fisher + Instant Repeat Cache + Sorry Broadcast
// @namespace    https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @version      1.7
// @description  Solves Gimkit multiple-choice & text-input questions via Gemini, auto-fishes in Fishtopia, handles 3s wrong-answer cooldowns, self-heals repeat cache, and displays Sorry Broadcast HUD
// @author       idk-beep
// @license      MIT
// @homepageURL  https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @supportURL   https://github.com/idk-beep/TamperMonkey-Assignment-Completers/issues
// @updateURL    https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/gimkit-gemini-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/gimkit-gemini-helper.user.js
// @match        *://*.gimkit.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      generativelanguage.googleapis.com
// ==/UserScript==

(function () {
  'use strict';

  // ================= CONFIGURATION =================
  const DEFAULT_API_KEY = ''; // Optional: paste AIza... key here, OR click "API Key" on the screen pill
  const GEMINI_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash'
  ];
  const MAX_MEMORY_IN_PROMPT = 8;
  // =================================================

  let botEnabled = true;
  let fishEnabled = true;
  let isBusy = false;
  let lastSolvedSignature = '';
  let lastQuestionText = '';
  let lastCacheKey = '';
  let lastGuess = '';
  let loggedCurrentIncorrect = false;
  let lastFishActionAt = 0;

  const kitCache = new Map(); // Instant 0ms recall when Gimkit repeats a question in the same session

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function getApiKey() {
    return (GM_getValue('gemini_api_key', '') || DEFAULT_API_KEY).trim();
  }

  // ---------- 1. PERSISTENT MISTAKE MEMORY ----------
  function loadMistakes() {
    try {
      const raw = GM_getValue('gimkit_mistakes_log', '[]');
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  function saveMistake(entry) {
    const mistakes = loadMistakes();
    mistakes.push(entry);
    const trimmed = mistakes.slice(-50);
    GM_setValue('gimkit_mistakes_log', JSON.stringify(trimmed));
    return mistakes.length;
  }

  function clearMistakes() {
    GM_setValue('gimkit_mistakes_log', '[]');
  }

  function appendMistakeMemory(basePrompt) {
    const recent = loadMistakes().slice(-MAX_MEMORY_IN_PROMPT);
    if (recent.length === 0) return basePrompt;

    const lines = ['\nPAST MISTAKES TO AVOID (DO NOT REPEAT THESE ERRORS):'];
    recent.forEach((m, idx) => {
      lines.push(
        `${idx + 1}. Prompt: ${(m.question || '').slice(0, 140)} | Wrong Guess: ${m.guess} | Correct: ${m.correct_answer}`
      );
    });
    return basePrompt + '\n' + lines.join('\n');
  }

  // ---------- 2. GEMINI API CALL WITH AUTOMATIC FALLBACK ----------
  function callSingleGeminiModel(apiKey, model, systemPrompt, userPrompt) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const thinkingLevel = model === 'gemini-3.8-flash' ? 'LOW' : 'MINIMAL';

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt }]
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: userPrompt }]
            }
          ],
          generationConfig: {
            thinkingConfig: { thinkingLevel }
          }
        }),
        timeout: 18000,
        onload: (res) => {
          try {
            const data = JSON.parse(res.responseText);
            if (res.status !== 200) {
              const apiMsg = data?.error?.message || `HTTP ${res.status}`;
              const err = new Error(`Gemini API (${res.status}): ${apiMsg}`);
              err.status = res.status;
              reject(err);
              return;
            }
            const parts = data?.candidates?.[0]?.content?.parts || [];
            let text = parts.map((p) => p.text || '').join('').trim();
            text = text.replace(/^[`"' \n]+|[`"' \n]+$/g, '');
            resolve(text);
          } catch (err) {
            reject(new Error('Failed to parse Gemini response: ' + err.message));
          }
        },
        onerror: () => reject(new Error('Network error reaching Gemini API')),
        ontimeout: () => {
          const err = new Error('Request timed out');
          err.status = 504;
          reject(err);
        }
      });
    });
  }

  async function askGeminiWithFallback(systemPrompt, userPrompt) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Missing Gemini API key');

    let lastErr = null;
    for (const model of GEMINI_MODELS) {
      try {
        const shortName = model.replace('gemini-', '');
        updateHudStatus(`Asking ${shortName}...`);
        const reply = await callSingleGeminiModel(apiKey, model, systemPrompt, userPrompt);
        if (reply) return reply;
      } catch (err) {
        lastErr = err;
        if ([404, 429, 500, 502, 503, 504].includes(err.status)) {
          console.warn(`[Gimkit Helper] ${model} unavailable (${err.status}), failing over...`);
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('All Gemini fallback models busy');
  }

  // ---------- 3. SANDBOX-SAFE GIMKIT / REACT TILE & KEY CLICKER ----------
  function unwrapPageNode(el) {
    if (!el) return null;
    if (el.wrappedJSObject) return el.wrappedJSObject;
    return el;
  }

  function triggerReactPropsClick(startEl, syntheticEvt) {
    let cur = unwrapPageNode(startEl);
    let depth = 0;
    while (cur && cur !== document.body && depth < 14) {
      let keys = [];
      try {
        keys = Object.keys(cur);
      } catch (_) {}
      const propsKey = keys.find(
        (k) => k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$')
      );
      if (propsKey && cur[propsKey]) {
        const props = cur[propsKey];
        if (typeof props.onPointerDown === 'function') {
          try { props.onPointerDown(syntheticEvt); } catch (_) {}
        }
        if (typeof props.onMouseDown === 'function') {
          try { props.onMouseDown(syntheticEvt); } catch (_) {}
        }
        if (typeof props.onClick === 'function') {
          try {
            props.onClick(syntheticEvt);
            return true;
          } catch (_) {}
        }
      }
      cur = cur.parentElement;
      depth++;
    }
    return false;
  }

  function clickGimkitElement(targetEl, fallbackTileEl = null) {
    if (!targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);

    // Do NOT pass isolated-world `view` so MouseEvent/PointerEvent dispatch cleanly to main-world React
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: cx,
      clientY: cy,
      screenX: cx,
      screenY: cy,
      button: 0,
      buttons: 1,
      which: 1
    };

    const hitEl = document.elementFromPoint(cx, cy) || targetEl;
    const targets = Array.from(new Set([targetEl, fallbackTileEl, hitEl].filter(Boolean)));

    for (const el of targets) {
      try {
        if (typeof PointerEvent !== 'undefined') {
          el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
          el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
      } catch (_) {}

      try {
        el.dispatchEvent(new MouseEvent('mouseover', common));
        el.dispatchEvent(new MouseEvent('mousedown', common));
      } catch (_) {}

      if (typeof el.focus === 'function') {
        try { el.focus({ preventScroll: true }); } catch (_) {}
      }

      try {
        if (typeof PointerEvent !== 'undefined') {
          el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
      } catch (_) {}

      try {
        el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
      } catch (_) {}
    }

    const fakeReactEvent = {
      ...common,
      nativeEvent: new MouseEvent('click', common),
      currentTarget: unwrapPageNode(targetEl),
      target: unwrapPageNode(targetEl),
      preventDefault: () => {},
      stopPropagation: () => {},
      persist: () => {}
    };
    triggerReactPropsClick(targetEl, fakeReactEvent);
  }

  function pressGameActionKeys(includeSpace = false) {
    const keysToSend = includeSpace
      ? [
          { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 },
          { key: ' ', code: 'Space', keyCode: 32, which: 32 }
        ]
      : [{ key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }];

    const canvas = document.querySelector('#game-div canvas, canvas');
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const targets = [document.activeElement, canvas, document.body, document, pageWin].filter(Boolean);

    for (const k of keysToSend) {
      const keyOpts = {
        ...k,
        bubbles: true,
        cancelable: true,
        composed: true
      };
      for (const t of targets) {
        try {
          t.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
          t.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
          t.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
        } catch (_) {}
      }
    }
  }

  function setReactNativeValue(el, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function isElementVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return false;
    let cur = el;
    while (cur && cur !== document.body) {
      const st = window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.1) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  }

  // ---------- 4. FISHTOPIA AUTO-CASTER & "FISH AGAIN" HANDLER ----------
  function handleFishtopiaAutomation() {
    if (!fishEnabled) return false;

    const fishAgainBtn = Array.from(document.querySelectorAll('button')).find((btn) => {
      if (btn.closest('#gimkit-helper-pill') || btn.closest('#gimkit-sorry-broadcast')) return false;
      const txt = (btn.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return txt === 'fish again' && !btn.disabled && isElementVisible(btn);
    });

    if (fishAgainBtn) {
      if (Date.now() - lastFishActionAt < 900) return true;
      const modal = fishAgainBtn.closest('.sc-kMImeu') || fishAgainBtn.parentElement?.parentElement;
      const caughtLabel = modal
        ? Array.from(modal.querySelectorAll('div'))
            .map((d) => (d.innerText || '').trim())
            .find((t) => /caught!/i.test(t))
        : '';
      updateHudStatus(caughtLabel ? `${caughtLabel.slice(0, 18)} -> Again` : 'Fish Again...');
      clickGimkitElement(fishAgainBtn, fishAgainBtn);
      lastFishActionAt = Date.now();
      return true;
    }

    const castLabelDiv = Array.from(document.querySelectorAll('div')).find((d) => {
      if (d.closest('#gimkit-helper-pill') || d.closest('#gimkit-sorry-broadcast')) return false;
      return (d.innerText || '').trim().toLowerCase() === 'cast fishing rod' && isElementVisible(d);
    });

    if (castLabelDiv) {
      if (Date.now() - lastFishActionAt < 1400) {
        updateHudStatus('Casting...');
        return true;
      }
      const promptBox =
        castLabelDiv.closest('.medium-shadow') ||
        castLabelDiv.parentElement?.parentElement ||
        castLabelDiv;
      updateHudStatus('Casting rod...');
      clickGimkitElement(promptBox, promptBox);
      pressGameActionKeys(false);
      lastFishActionAt = Date.now();
      return true;
    }

    return false;
  }

  // ---------- 5. "SORRY BROADCAST" HUD & INCORRECT SCREEN HANDLER ----------
  function showSorryBroadcast({ count, question, guess, correctAnswer }) {
    let banner = document.getElementById('gimkit-sorry-broadcast');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'gimkit-sorry-broadcast';
      Object.assign(banner.style, {
        position: 'fixed',
        top: '16px',
        right: '16px',
        width: '350px',
        zIndex: '2147483647',
        background: '#18181b',
        color: '#fafafa',
        border: '2px solid #ef4444',
        borderRadius: '10px',
        padding: '14px 16px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '13px',
        lineHeight: '1.4',
        boxShadow: '0 12px 30px rgba(0,0,0,0.45)',
        pointerEvents: 'none',
        transition: 'opacity 0.3s ease'
      });
      document.body.appendChild(banner);
    }

    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    banner.style.opacity = '1';
    banner.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <strong style="color:#f87171;font-size:14px;letter-spacing:0.4px;">SORRY BROADCAST (#${count})</strong>
        <span style="background:#7f1d1d;color:#fecaca;padding:2px 6px;border-radius:4px;font-size:11px;">CACHED</span>
      </div>
      <div style="margin-bottom:4px;color:#d4d4d8;font-size:12px;">${esc((question || '').slice(0, 90))}</div>
      <div style="margin-bottom:4px;"><span style="color:#a1a1aa;">Your guess:</span> <span style="color:#fca5a5;">${esc(guess)}</span></div>
      <div style="margin-bottom:6px;"><span style="color:#a1a1aa;">Correct:</span> <strong style="color:#4ade80;">${esc(correctAnswer)}</strong></div>
      <div style="color:#38bdf8;font-size:11px;font-weight:600;">Waiting out cooldown &amp; clicking Continue...</div>
    `;

    clearTimeout(window.__gimkitSorryTimer);
    window.__gimkitSorryTimer = setTimeout(() => {
      if (banner) banner.style.opacity = '0';
    }, 8000);
  }

  function checkAndLogIncorrectScreen() {
    const vh = window.innerHeight;
    const visibleDivs = Array.from(document.querySelectorAll('div')).filter((d) => {
      if (d.closest('#gimkit-helper-pill') || d.closest('#gimkit-sorry-broadcast')) return false;
      const r = d.getBoundingClientRect();
      return r.width > 80 && r.height > 20 && r.top < vh * 0.72 && isElementVisible(d);
    });

    const incorrectHeader = visibleDivs.find((d) => (d.innerText || '').trim() === 'Incorrect!');
    if (!incorrectHeader) {
      loggedCurrentIncorrect = false;
      return false;
    }

    if (loggedCurrentIncorrect) return true;

    const labelDiv = visibleDivs.find((d) => (d.innerText || '').trim().toLowerCase() === 'correct answer:');
    let revealedAnswer = '';
    if (labelDiv) {
      const labelRect = labelDiv.getBoundingClientRect();
      const belowCandidates = visibleDivs
        .filter((d) => {
          const t = (d.innerText || '').trim();
          if (!t || t === 'Incorrect!' || t.toLowerCase() === 'correct answer:' || /^continue/i.test(t)) return false;
          const r = d.getBoundingClientRect();
          return r.top >= labelRect.bottom - 5 && r.top < vh * 0.72;
        })
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

      if (belowCandidates.length > 0) {
        revealedAnswer = belowCandidates[0].innerText.replace(/\s+/g, ' ').trim();
      }
    }

    if (revealedAnswer && lastCacheKey) {
      kitCache.set(lastCacheKey, revealedAnswer);
    }

    const totalCount = saveMistake({
      question: lastQuestionText || 'Unknown prompt',
      guess: lastGuess || 'Unknown',
      correct_answer: revealedAnswer || 'Unknown'
    });

    updateHudStatus(`Logged mistake #${totalCount}`);
    showSorryBroadcast({
      count: totalCount,
      question: lastQuestionText,
      guess: lastGuess || 'Unknown',
      correctAnswer: revealedAnswer || 'See screen'
    });

    loggedCurrentIncorrect = true;
    return true;
  }

  // ---------- 6. SUBMIT & CONTINUE (WITH 3S COOLDOWN SUPPORT) ----------
  function findBottomActionTile(prefixLower) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Search specific interactive tile elements first, then generic divs/buttons
    const selectorGroups = [
      'div[heightpercentage="100"]',
      'div[heightpercentage]',
      'div[buttoncolor]',
      'button',
      'div'
    ];

    for (const sel of selectorGroups) {
      const candidates = Array.from(document.querySelectorAll(sel));
      for (const el of candidates) {
        if (el.closest('#gimkit-helper-pill') || el.closest('#gimkit-sorry-broadcast')) continue;
        const text = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (!text.startsWith(prefixLower)) continue;

        const rect = el.getBoundingClientRect();
        if (rect.width > vw * 0.25 && rect.height > 45 && rect.top > vh * 0.45 && isElementVisible(el)) {
          return el;
        }
      }
    }
    return null;
  }

  function handleContinueAndCooldown() {
    const continueTile = findBottomActionTile('continue');
    if (!continueTile) return false;

    const cooldownNode = Array.from(continueTile.querySelectorAll('div')).find((d) =>
      /\(\d+s\)/i.test(d.textContent || '')
    );

    if (cooldownNode) {
      const st = window.getComputedStyle(cooldownNode);
      const rect = cooldownNode.getBoundingClientRect();
      const stillCooling = parseFloat(st.opacity || '0') > 0.15 && rect.width > 2;
      if (stillCooling) {
        const secs = (cooldownNode.textContent || '').trim();
        updateHudStatus(`Cooldown ${secs}...`);
        return true;
      }
    }

    updateHudStatus('Clicking Continue...');
    // Target the exact <div heightpercentage="100" style="cursor: pointer"> element
    const clickableCard =
      continueTile.matches('div[heightpercentage]')
        ? continueTile
        : continueTile.querySelector('div[heightpercentage]') || continueTile;

    clickGimkitElement(clickableCard, continueTile.parentElement);
    pressGameActionKeys(true);

    lastSolvedSignature = '';
    loggedCurrentIncorrect = false;
    return true;
  }

  function clickTextSubmitIfReady(textInput) {
    if (!textInput || !(textInput.value || '').trim()) return false;
    const submitEl = findBottomActionTile('submit');
    if (!submitEl) return false;

    updateHudStatus('Submitting...');
    clickGimkitElement(submitEl, submitEl.parentElement);

    const form = textInput.closest('form');
    if (form) {
      try {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      } catch (_) {}
    }
    return true;
  }

  // ---------- 7. GIMKIT QUESTION & CHOICES DETECTOR ----------
  function detectQuestionAndChoices() {
    const vh = window.innerHeight;

    const spans = Array.from(document.querySelectorAll('span.notranslate')).filter((sp) => {
      if (sp.closest('#gimkit-helper-pill') || sp.closest('#gimkit-sorry-broadcast')) return false;
      const txt = (sp.innerText || '').replace(/\s+/g, ' ').trim();
      return txt.length > 0 && isElementVisible(sp);
    });

    if (spans.length === 0) return null;

    spans.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 30) return ra.top - rb.top;
      return ra.left - rb.left;
    });

    const questionSpan = spans[0];
    const qRect = questionSpan.getBoundingClientRect();
    if (qRect.top > vh * 0.48) return null;

    const questionText = questionSpan.innerText.replace(/\s+/g, ' ').trim();

    const textInput = Array.from(document.querySelectorAll('input[type="text"], input:not([type])')).find(
      (inp) => !inp.closest('#gimkit-helper-pill') && isElementVisible(inp)
    );

    if (textInput && spans.length === 1) {
      return {
        mode: 'text',
        questionText,
        textInput
      };
    }

    const choiceSpans = spans.slice(1).filter((sp) => {
      const r = sp.getBoundingClientRect();
      return r.top > qRect.bottom + 10;
    });

    if (choiceSpans.length < 2) return null;

    const choices = choiceSpans.map((sp, idx) => {
      const clickableTile = sp.closest('div[heightpercentage]') || sp.parentElement?.parentElement || sp;
      return {
        tileEl: clickableTile,
        spanEl: sp,
        letter: String.fromCharCode(65 + idx),
        text: sp.innerText.replace(/\s+/g, ' ').trim()
      };
    });

    return {
      mode: 'mc',
      questionText,
      choices
    };
  }

  async function solveCurrentGimkitScreen() {
    // 1) Fishtopia auto-fishing ("Cast Fishing Rod" / "Fish Again")
    if (handleFishtopiaAutomation()) {
      await sleep(350);
      return true;
    }

    // 2) Check if "Incorrect!" feedback screen is showing -> log, update cache, show Sorry Broadcast
    checkAndLogIncorrectScreen();

    // 3) Handle "Continue" or active 3s wrong-answer cooldown
    if (handleContinueAndCooldown()) {
      await sleep(350);
      return true;
    }

    // 4) Question & Choice / Text-Input Solver
    if (!getApiKey()) {
      updateHudStatus('Click "API Key"');
      return false;
    }

    const detected = detectQuestionAndChoices();
    if (!detected) return false;

    if (detected.mode === 'mc') {
      const choicesKey = detected.choices.map((c) => c.text).sort().join('||');
      const cacheKey = `${detected.questionText}::${choicesKey}`;
      const signature = `${detected.questionText}::${detected.choices.map((c) => c.text).join('|')}`;

      if (signature === lastSolvedSignature) return false;

      let winningText = kitCache.get(cacheKey) || '';

      if (winningText) {
        updateHudStatus(`Cached: ${winningText.slice(0, 20)}`);
      } else {
        const sysPrompt = appendMistakeMemory(
          [
            'You are solving a fast-paced Gimkit flashcard/quiz question (such as Spanish-English vocabulary, definitions, or trivia).',
            'Return ONLY the exact text of the single correct answer choice (without A/B/C/D prefix). No explanation, no quotes.'
          ].join('\n')
        );

        const userPrompt = [
          `Prompt: ${detected.questionText}`,
          `Choices:\n${detected.choices.map((c) => `${c.letter}) ${c.text}`).join('\n')}`,
          '\nOutput ONLY the exact text of the winning choice:'
        ].join('\n\n');

        const rawReply = await askGeminiWithFallback(sysPrompt, userPrompt);
        const norm = (s) => s.replace(/^[A-D][\)\.\:]\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
        const target = norm(rawReply);

        const matched =
          detected.choices.find((c) => norm(c.text) === target) ||
          detected.choices.find((c) => c.letter.toLowerCase() === target) ||
          detected.choices.find((c) => norm(c.text).includes(target) || target.includes(norm(c.text)));

        if (!matched) {
          console.warn('[Gimkit Helper] Choice mismatch:', rawReply, detected.choices.map((c) => c.text));
          updateHudStatus('Choice mismatch');
          return false;
        }

        winningText = matched.text;
        kitCache.set(cacheKey, winningText);
      }

      const targetChoice =
        detected.choices.find((c) => c.text.toLowerCase() === winningText.toLowerCase()) ||
        detected.choices.find((c) => c.text === winningText) ||
        detected.choices[0];

      lastQuestionText = detected.questionText;
      lastCacheKey = cacheKey;
      lastGuess = targetChoice.text;
      lastSolvedSignature = signature;

      updateHudStatus(`Clicking: ${targetChoice.text.slice(0, 20)}`);
      clickGimkitElement(targetChoice.tileEl, targetChoice.spanEl);
      await sleep(450);
      return true;
    }

    if (detected.mode === 'text') {
      const cacheKey = `TEXT::${detected.questionText}`;
      const signature = cacheKey;

      if (signature === lastSolvedSignature) {
        if (clickTextSubmitIfReady(detected.textInput)) {
          await sleep(450);
          return true;
        }
        return false;
      }

      let answerText = kitCache.get(cacheKey) || '';
      if (!answerText) {
        const sysPrompt = appendMistakeMemory(
          [
            'You are solving a Gimkit typed-answer flashcard question.',
            'Return ONLY the exact short answer word or phrase. No explanation, no quotes.'
          ].join('\n')
        );
        answerText = await askGeminiWithFallback(sysPrompt, `Prompt: ${detected.questionText}\n\nAnswer:`);
        if (answerText) kitCache.set(cacheKey, answerText.trim());
      }

      if (!answerText) return false;

      const cleanAns = answerText.trim();
      detected.textInput.focus();
      setReactNativeValue(detected.textInput, cleanAns);

      lastQuestionText = detected.questionText;
      lastCacheKey = cacheKey;
      lastGuess = cleanAns;
      lastSolvedSignature = signature;

      await sleep(220);
      clickTextSubmitIfReady(detected.textInput);

      detected.textInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
      detected.textInput.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );

      updateHudStatus(`Submitted: ${cleanAns.slice(0, 18)}`);
      await sleep(450);
      return true;
    }

    return false;
  }

  // ---------- 8. MINI CONTROL PILL ----------
  function mountControlPill() {
    if (document.getElementById('gimkit-helper-pill')) return;
    const pill = document.createElement('div');
    pill.id = 'gimkit-helper-pill';
    Object.assign(pill.style, {
      position: 'fixed',
      bottom: '14px',
      right: '14px',
      zIndex: '2147483647',
      background: '#18181b',
      color: '#f4f4f5',
      border: '1px solid #3f3f46',
      borderRadius: '8px',
      padding: '8px 12px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      boxShadow: '0 6px 20px rgba(0,0,0,0.35)'
    });

    pill.innerHTML = `
      <span id="gimkit-helper-status" style="color:#a1a1aa;">${getApiKey() ? 'Ready' : 'Set API Key'}</span>
      <button id="gimkit-toggle-btn" style="background:#16a34a;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">ON</button>
      <button id="gimkit-fish-btn" style="background:#0284c7;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">Fish: ON</button>
      <button id="gimkit-key-btn" style="background:#2563eb;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">API Key</button>
      <button id="gimkit-clear-btn" style="background:#27272a;color:#d4d4d8;border:1px solid #3f3f46;border-radius:5px;padding:4px 8px;cursor:pointer;">Clear Log (${loadMistakes().length})</button>
    `;
    document.body.appendChild(pill);

    document.getElementById('gimkit-toggle-btn').onclick = () => {
      botEnabled = !botEnabled;
      const btn = document.getElementById('gimkit-toggle-btn');
      btn.textContent = botEnabled ? 'ON' : 'PAUSED';
      btn.style.background = botEnabled ? '#16a34a' : '#dc2626';
      updateHudStatus(botEnabled ? 'Resumed' : 'Paused');
    };

    document.getElementById('gimkit-fish-btn').onclick = () => {
      fishEnabled = !fishEnabled;
      const btn = document.getElementById('gimkit-fish-btn');
      btn.textContent = fishEnabled ? 'Fish: ON' : 'Fish: OFF';
      btn.style.background = fishEnabled ? '#0284c7' : '#52525b';
      updateHudStatus(fishEnabled ? 'Auto-fish ON' : 'Auto-fish OFF');
    };

    document.getElementById('gimkit-key-btn').onclick = () => {
      const current = getApiKey();
      const entered = prompt('Enter your Google Gemini API key (AIza...):', current);
      if (entered !== null) {
        GM_setValue('gemini_api_key', entered.trim());
        updateHudStatus(entered.trim() ? 'Key saved' : 'Set API Key');
      }
    };

    document.getElementById('gimkit-clear-btn').onclick = () => {
      clearMistakes();
      kitCache.clear();
      document.getElementById('gimkit-clear-btn').textContent = 'Clear Log (0)';
      updateHudStatus('Memory cleared');
    };
  }

  function updateHudStatus(msg) {
    const statusEl = document.getElementById('gimkit-helper-status');
    const clearBtn = document.getElementById('gimkit-clear-btn');
    if (statusEl) statusEl.textContent = msg;
    if (clearBtn) clearBtn.textContent = `Clear Log (${loadMistakes().length})`;
  }

  // ---------- 9. MAIN AUTOMATION LOOP ----------
  async function mainLoop() {
    mountControlPill();

    while (true) {
      await sleep(450);
      if (!botEnabled || isBusy) continue;

      try {
        isBusy = true;
        await solveCurrentGimkitScreen();
      } catch (err) {
        console.error('[Gimkit Helper Error]', err);
        updateHudStatus((err.message || 'API error').slice(0, 26));
        await sleep(1500);
      } finally {
        isBusy = false;
      }
    }
  }

  mainLoop();
})();
