// ==UserScript==
// @name         Gimkit Gemini Auto-Solver + Instant Repeat Cache
// @namespace    https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @version      1.3
// @description  Solves Gimkit multiple-choice & text-input questions via Gemini, triggers React tile handlers safely across Tampermonkey sandbox, caches repeats, and auto-clicks Continue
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
  // =================================================

  let botEnabled = true;
  let isBusy = false;
  let lastSolvedSignature = '';
  const kitCache = new Map(); // Instant 0ms recall when Gimkit repeats a question in the same session

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function getApiKey() {
    return (GM_getValue('gemini_api_key', '') || DEFAULT_API_KEY).trim();
  }

  // ---------- 1. GEMINI API CALL WITH AUTOMATIC FALLBACK ----------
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

  // ---------- 2. SANDBOX-SAFE GIMKIT / REACT TILE CLICKER ----------
  function triggerReactPropsClick(startEl, syntheticEvt) {
    let cur = startEl;
    let depth = 0;
    while (cur && cur !== document.body && depth < 12) {
      const propsKey = Object.keys(cur).find(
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
    const nativeWin = document.defaultView || undefined;

    const common = {
      ...(nativeWin ? { view: nativeWin } : {}),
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
    const targets = Array.from(new Set([hitEl, targetEl, fallbackTileEl].filter(Boolean)));

    for (const el of targets) {
      try {
        if (typeof PointerEvent !== 'undefined') {
          el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
          el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
      } catch (_) {}

      el.dispatchEvent(new MouseEvent('mouseover', common));
      el.dispatchEvent(new MouseEvent('mousedown', common));
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });

      try {
        if (typeof PointerEvent !== 'undefined') {
          el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
      } catch (_) {}

      el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
    }

    const fakeReactEvent = {
      ...common,
      nativeEvent: new MouseEvent('click', common),
      currentTarget: hitEl,
      target: hitEl,
      preventDefault: () => {},
      stopPropagation: () => {},
      persist: () => {}
    };
    triggerReactPropsClick(hitEl, fakeReactEvent);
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

  // ---------- 3. GIMKIT SPAN.NOTRANSLATE + TILE DETECTOR ----------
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

  function clickContinueIfVisible() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const allNodes = Array.from(document.querySelectorAll('div, button'));
    for (const el of allNodes) {
      if (el.id === 'gimkit-helper-pill' || el.closest('#gimkit-helper-pill')) continue;
      if ((el.innerText || '').trim() !== 'Continue') continue;

      const rect = el.getBoundingClientRect();
      if (rect.width > vw * 0.3 && rect.height > 55 && rect.top > vh * 0.4 && isElementVisible(el)) {
        updateHudStatus('Continue...');
        clickGimkitElement(el, el.closest('div[heightpercentage]') || el.parentElement);
        lastSolvedSignature = '';
        return true;
      }
    }
    return false;
  }

  function detectQuestionAndChoices() {
    const vh = window.innerHeight;

    const spans = Array.from(document.querySelectorAll('span.notranslate')).filter((sp) => {
      if (sp.closest('#gimkit-helper-pill')) return false;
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
    if (clickContinueIfVisible()) {
      await sleep(550);
      return true;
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
        const sysPrompt = [
          'You are solving a fast-paced Gimkit flashcard/quiz question (such as Spanish-English vocabulary, definitions, or trivia).',
          'Return ONLY the exact text of the single correct answer choice (without A/B/C/D prefix). No explanation, no quotes.'
        ].join('\n');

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

      const targetChoice = detected.choices.find((c) => c.text === winningText) || detected.choices[0];
      updateHudStatus(`Clicking: ${targetChoice.text.slice(0, 20)}`);
      clickGimkitElement(targetChoice.spanEl, targetChoice.tileEl);
      lastSolvedSignature = signature;
      await sleep(500);
      clickContinueIfVisible();
      return true;
    }

    if (detected.mode === 'text') {
      const signature = `TEXT::${detected.questionText}`;
      if (signature === lastSolvedSignature) return false;

      let answerText = kitCache.get(signature) || '';
      if (!answerText) {
        const sysPrompt = [
          'You are solving a Gimkit typed-answer flashcard question.',
          'Return ONLY the exact short answer word or phrase. No explanation, no quotes.'
        ].join('\n');
        answerText = await askGeminiWithFallback(sysPrompt, `Prompt: ${detected.questionText}\n\nAnswer:`);
        if (answerText) kitCache.set(signature, answerText.trim());
      }

      if (!answerText) return false;

      detected.textInput.focus();
      setReactNativeValue(detected.textInput, answerText.trim());
      lastSolvedSignature = signature;
      await sleep(200);

      detected.textInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
      detected.textInput.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );

      updateHudStatus(`Typed: ${answerText.trim().slice(0, 20)}`);
      await sleep(500);
      clickContinueIfVisible();
      return true;
    }

    return false;
  }

  // ---------- 4. MINI CONTROL PILL ----------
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
      <button id="gimkit-key-btn" style="background:#2563eb;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">API Key</button>
    `;
    document.body.appendChild(pill);

    document.getElementById('gimkit-toggle-btn').onclick = () => {
      botEnabled = !botEnabled;
      const btn = document.getElementById('gimkit-toggle-btn');
      btn.textContent = botEnabled ? 'ON' : 'PAUSED';
      btn.style.background = botEnabled ? '#16a34a' : '#dc2626';
      updateHudStatus(botEnabled ? 'Resumed' : 'Paused');
    };

    document.getElementById('gimkit-key-btn').onclick = () => {
      const current = getApiKey();
      const entered = prompt('Enter your Google Gemini API key (AIza...):', current);
      if (entered !== null) {
        GM_setValue('gemini_api_key', entered.trim());
        updateHudStatus(entered.trim() ? 'Key saved' : 'Set API Key');
      }
    };
  }

  function updateHudStatus(msg) {
    const statusEl = document.getElementById('gimkit-helper-status');
    if (statusEl) statusEl.textContent = msg;
  }

  // ---------- 5. MAIN AUTOMATION LOOP ----------
  async function mainLoop() {
    mountControlPill();

    while (true) {
      await sleep(550);
      if (!botEnabled || isBusy) continue;

      if (!getApiKey()) {
        updateHudStatus('Click "API Key"');
        continue;
      }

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
