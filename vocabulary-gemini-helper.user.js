// ==UserScript==
// @name         Vocabulary.com Gemini Auto-Solver
// @namespace    https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @version      2.1
// @description  Solves Vocabulary.com Spell It (.sentence.complete strong), text MC, and multiple-image questions via Gemini Vision, and auto-advances past button.next.active
// @author       idk-beep
// @license      MIT
// @homepageURL  https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @supportURL   https://github.com/idk-beep/TamperMonkey-Assignment-Completers/issues
// @updateURL    https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/vocabulary-gemini-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/vocabulary-gemini-helper.user.js
// @match        *://*.vocabulary.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      generativelanguage.googleapis.com
// @connect      cdn.vocabulary.com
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

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function getApiKey() {
    return (GM_getValue('gemini_api_key', '') || DEFAULT_API_KEY).trim();
  }

  // ---------- 1. GEMINI API CALL (TEXT & MULTIMODAL VISION) ----------
  function callSingleGeminiModel(apiKey, model, systemPrompt, userParts) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const thinkingLevel = model === 'gemini-3.8-flash' ? 'LOW' : 'MINIMAL';
    const partsArray = typeof userParts === 'string' ? [{ text: userParts }] : userParts;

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
              parts: partsArray
            }
          ],
          generationConfig: {
            thinkingConfig: { thinkingLevel }
          }
        }),
        timeout: 22000,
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

  async function askGeminiWithFallback(systemPrompt, userParts) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Missing Gemini API key');

    let lastErr = null;
    for (const model of GEMINI_MODELS) {
      try {
        const shortName = model.replace('gemini-', '');
        updateHudStatus(`Asking ${shortName}...`);
        const reply = await callSingleGeminiModel(apiKey, model, systemPrompt, userParts);
        if (reply) return reply;
      } catch (err) {
        lastErr = err;
        if ([404, 429, 500, 502, 503, 504].includes(err.status)) {
          console.warn(`[Vcom Helper] ${model} unavailable (${err.status}), failing over...`);
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('All Gemini fallback models busy');
  }

  function fetchImageAsBase64(imageUrl) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: imageUrl,
        responseType: 'arraybuffer',
        timeout: 15000,
        onload: (res) => {
          if (res.status !== 200 || !res.response) {
            reject(new Error(`Image HTTP ${res.status}`));
            return;
          }
          const bytes = new Uint8Array(res.response);
          let binary = '';
          const chunkSize = 0x8000;
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
          }
          const mimeMatch = (res.responseHeaders || '').match(/content-type:\s*([^\r\n;]+)/i);
          const mimeType = mimeMatch ? mimeMatch[1].trim() : 'image/jpeg';
          resolve({ mimeType, data: btoa(binary) });
        },
        onerror: () => reject(new Error('Failed to fetch choice image')),
        ontimeout: () => reject(new Error('Image fetch timed out'))
      });
    });
  }

  // ---------- 2. PAGE-CONTEXT CLICK & INPUT HELPERS ----------
  function triggerReactHandlers(startEl, syntheticEvt) {
    let cur = startEl;
    let depth = 0;
    while (cur && cur !== document.body && depth < 8) {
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

  function clickElementCleanly(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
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

    const fakeReactEvent = {
      ...common,
      nativeEvent: new MouseEvent('click', common),
      currentTarget: el,
      target: el,
      preventDefault: () => {},
      stopPropagation: () => {},
      persist: () => {}
    };
    triggerReactHandlers(el, fakeReactEvent);

    if (typeof el.click === 'function') {
      try { el.click(); } catch (_) {}
    }

    try {
      const jq = pageWin.jQuery || pageWin.$;
      if (typeof jq === 'function') {
        jq(el).trigger('mousedown').trigger('mouseup').trigger('click');
      }
    } catch (_) {}
  }

  function setSpellInputValue(el, value) {
    const proto = pageWin.HTMLInputElement?.prototype || window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }

    el.focus();
    const lastChar = value.slice(-1) || 'a';
    const lastCode = lastChar.toUpperCase().charCodeAt(0);

    el.dispatchEvent(new KeyboardEvent('keydown', { key: lastChar, keyCode: lastCode, which: lastCode, bubbles: true }));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: lastChar, keyCode: lastCode, which: lastCode, bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));

    try {
      const jq = pageWin.jQuery || pageWin.$;
      if (typeof jq === 'function') {
        jq(el).val(value).trigger('input').trigger('keyup').trigger('change');
      }
    } catch (_) {}
  }

  function pressEnterOnElement(el) {
    const nativeWin = document.defaultView || undefined;
    const opts = {
      ...(nativeWin ? { view: nativeWin } : {}),
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));

    try {
      const jq = pageWin.jQuery || pageWin.$;
      if (typeof jq === 'function') {
        jq(el).trigger(jq.Event('keydown', { keyCode: 13, which: 13, key: 'Enter' }));
        jq(el).trigger(jq.Event('keyup', { keyCode: 13, which: 13, key: 'Enter' }));
      }
    } catch (_) {}
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 6 || rect.height < 6) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0.1;
  }

  // ---------- 3. NEXT QUESTION ADVANCE CONTROLLER ----------
  function findActiveNextButton() {
    const candidates = Array.from(
      document.querySelectorAll(
        'button.next.active, button[aria-label="Next question"].active, .challenge button.next:not([disabled]), .next.active'
      )
    );

    return (
      candidates.find((btn) => {
        if (btn.closest('#vcom-helper-pill')) return false;
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        return isVisible(btn);
      }) || null
    );
  }

  function firePageAdvanceKeys(targetEl) {
    const nativeWin = document.defaultView || undefined;
    const keys = [
      { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 },
      { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39 }
    ];

    const keyTargets = Array.from(
      new Set([targetEl, document.activeElement, document.body, document, pageWin].filter(Boolean))
    );

    for (const k of keys) {
      const opts = {
        ...(nativeWin ? { view: nativeWin } : {}),
        key: k.key,
        code: k.code,
        keyCode: k.keyCode,
        which: k.which,
        bubbles: true,
        cancelable: true
      };
      for (const t of keyTargets) {
        try {
          t.dispatchEvent(new KeyboardEvent('keydown', opts));
          t.dispatchEvent(new KeyboardEvent('keypress', opts));
          t.dispatchEvent(new KeyboardEvent('keyup', opts));
        } catch (_) {}
      }
      try {
        const jq = pageWin.jQuery || pageWin.$;
        if (typeof jq === 'function') {
          jq(document).trigger(jq.Event('keydown', { keyCode: k.keyCode, which: k.which, key: k.key }));
        }
      } catch (_) {}
    }
  }

  async function clickNextIfReady() {
    const nextBtn = findActiveNextButton();
    if (!nextBtn) return false;

    updateHudStatus('Next question...');

    const innerSpan = nextBtn.querySelector('span');
    if (innerSpan) clickElementCleanly(innerSpan);
    clickElementCleanly(nextBtn);
    firePageAdvanceKeys(nextBtn);

    lastSolvedSignature = '';
    await sleep(450);
    return true;
  }

  // ---------- 4. ACTIVE CHALLENGE SLIDE DETECTOR ----------
  function getActiveChallengeSlide() {
    const slides = Array.from(document.querySelectorAll('.challenge-slide'));
    if (slides.length === 0) return null;

    const activeUnanswered = slides.find(
      (s) =>
        s.classList.contains('selected') &&
        !s.classList.contains('complete') &&
        !s.classList.contains('correct') &&
        isVisible(s)
    );
    if (activeUnanswered) return activeUnanswered;

    const selected = slides.find((s) => s.classList.contains('selected') && isVisible(s));
    if (selected) return selected;

    const centerX = window.innerWidth / 2;
    return (
      slides
        .filter(isVisible)
        .sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return Math.abs(ra.left + ra.width / 2 - centerX) - Math.abs(rb.left + rb.width / 2 - centerX);
        })[0] || null
    );
  }

  function extractBgImageUrl(el) {
    const raw = el.style.backgroundImage || window.getComputedStyle(el).backgroundImage || '';
    const match = raw.match(/url\(["']?(.*?)["']?\)/i);
    return match ? match[1] : '';
  }

  async function solveCurrentChallengeSlide() {
    // 1) Always advance first if button.next.active is visible
    if (await clickNextIfReady()) {
      return true;
    }

    const slide = getActiveChallengeSlide();
    if (!slide) return false;

    // If current slide is already marked complete/correct, force advance
    if (slide.classList.contains('complete') || slide.classList.contains('correct')) {
      return await clickNextIfReady();
    }

    const questionEl = slide.querySelector('.question');
    const templateType = questionEl?.getAttribute('data-template') || slide.getAttribute('data-slide-type') || '';

    // ----- MODE A: SPELL-IT (.sentence.complete strong) -----
    const spellInput = Array.from(
      slide.querySelectorAll('input.wordspelling, input[type="text"]')
    ).find((inp) => isVisible(inp) && !inp.disabled && !inp.closest('#vcom-helper-pill'));

    const spellBtn = Array.from(
      slide.querySelectorAll('button.spellit.ss-write.left, button.spellit')
    ).find((b) => isVisible(b) && /spell it/i.test((b.innerText || '').trim()));

    if (templateType === 'spelling' || (spellInput && spellBtn)) {
      const strongEl = slide.querySelector('.sentence.complete strong');
      const exactWord = (strongEl?.textContent || '').trim();

      if (!exactWord) {
        updateHudStatus('No .sentence.complete');
        return false;
      }

      if ((spellInput.value || '').trim().toLowerCase() !== exactWord.toLowerCase()) {
        setSpellInputValue(spellInput, exactWord);
        await sleep(180);
      }

      updateHudStatus(`Spell It: ${exactWord}`);
      if (spellBtn) {
        clickElementCleanly(spellBtn);
      }
      pressEnterOnElement(spellInput);

      for (let i = 0; i < 8; i++) {
        await sleep(250);
        if (await clickNextIfReady()) return true;
        if (slide.classList.contains('complete') || slide.classList.contains('correct')) break;
      }
      return true;
    }

    // ----- MODE B: MULTIPLE-IMAGE (div.question.typeI[data-template="multiple-image"]) -----
    const isImageQuestion =
      templateType === 'multiple-image' || Boolean(slide.querySelector('.question.typeI'));

    if (isImageQuestion) {
      const imgChoiceEls = Array.from(slide.querySelectorAll('.choices a')).filter(
        (el) =>
          !el.classList.contains('wrong') &&
          !el.classList.contains('incorrect') &&
          isVisible(el)
      );

      if (imgChoiceEls.length >= 1) {
        if (!getApiKey()) {
          updateHudStatus('Click "API Key"');
          return false;
        }

        const wordWrap = slide.querySelector('.word');
        const promptWord = (wordWrap?.innerText || '').replace(/\s+/g, ' ').trim();

        const candidates = imgChoiceEls
          .map((el, idx) => ({
            el,
            num: (el.getAttribute('accesskey') || String(idx + 1)).trim(),
            url: extractBgImageUrl(el)
          }))
          .filter((c) => c.url);

        if (candidates.length === 0) return false;

        const signature = `IMG::${promptWord}::${candidates.map((c) => `${c.num}:${c.url}`).join('|')}`;
        if (signature === lastSolvedSignature) return false;

        // If only 1 valid image choice remains after eliminations, click it immediately
        if (candidates.length === 1) {
          updateHudStatus(`Image #${candidates[0].num}`);
          clickElementCleanly(candidates[0].el);
          lastSolvedSignature = signature;
          await sleep(400);
          return true;
        }

        updateHudStatus('Loading images...');
        const fetched = await Promise.all(
          candidates.map(async (c) => ({
            ...c,
            imgData: await fetchImageAsBase64(c.url)
          }))
        );

        const sysPrompt = [
          'You are solving a Vocabulary.com "choose the best picture" question.',
          'Examine each numbered image carefully and determine which image best illustrates the target vocabulary word.',
          'Return ONLY the single choice number (e.g., 1, 2, 3, or 4). No words, no punctuation, no explanation.'
        ].join('\n');

        const userParts = [
          { text: `Task: ${promptWord}\nWhich image number best represents this word?` }
        ];
        for (const item of fetched) {
          userParts.push({ text: `Option ${item.num}:` });
          userParts.push({
            inlineData: {
              mimeType: item.imgData.mimeType,
              data: item.imgData.data
            }
          });
        }
        userParts.push({ text: 'Reply with ONLY the winning option number:' });

        const rawReply = await askGeminiWithFallback(sysPrompt, userParts);
        const pickedNum = (rawReply.match(/[1-4]/) || [])[0] || '';
        const matched = fetched.find((c) => c.num === pickedNum);

        if (!matched) {
          console.warn('[Vcom Helper] Image choice mismatch:', rawReply, fetched.map((c) => c.num));
          updateHudStatus('Image mismatch');
          return false;
        }

        updateHudStatus(`Image #${matched.num}`);
        clickElementCleanly(matched.el);
        lastSolvedSignature = signature;

        for (let i = 0; i < 8; i++) {
          await sleep(250);
          if (await clickNextIfReady()) return true;
        }
        return true;
      }
    }

    // ----- MODE C: STANDARD TEXT MULTIPLE CHOICE -----
    const instructions = (slide.querySelector('.instructions')?.innerText || '').replace(/\s+/g, ' ').trim();
    const sentence = (slide.querySelector('.sentence, .question, .blurb')?.innerText || '').replace(/\s+/g, ' ').trim();
    const promptText = [instructions, sentence].filter(Boolean).join('\n');

    const choiceEls = Array.from(slide.querySelectorAll('.choices a, .choices button, ul.choices li')).filter(
      (el) =>
        !el.classList.contains('wrong') &&
        !el.classList.contains('incorrect') &&
        isVisible(el)
    );

    if (choiceEls.length >= 2) {
      if (!getApiKey()) {
        updateHudStatus('Click "API Key"');
        return false;
      }

      const choices = choiceEls.map((el, idx) => ({
        el,
        letter: String.fromCharCode(65 + idx),
        text: (el.innerText || '').replace(/\s+/g, ' ').trim()
      }));

      const signature = `MC::${promptText}::${choices.map((c) => c.text).join('|')}`;
      if (signature === lastSolvedSignature) return false;

      const sysPrompt = [
        'You are solving a Vocabulary.com challenge question.',
        'Return ONLY the exact text of the single best answer choice (without A/B/C/D prefix). No explanation, no quotes.'
      ].join('\n');

      const userPrompt = [
        `Question:\n${promptText}`,
        `Choices:\n${choices.map((c) => `${c.letter}) ${c.text}`).join('\n')}`,
        'Output ONLY the exact text of the winning choice:'
      ].join('\n\n');

      const rawReply = await askGeminiWithFallback(sysPrompt, userPrompt);
      const norm = (s) => s.replace(/^[A-D][\)\.\:]\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
      const target = norm(rawReply);

      const matched =
        choices.find((c) => norm(c.text) === target) ||
        choices.find((c) => c.letter.toLowerCase() === target) ||
        choices.find((c) => norm(c.text).includes(target) || target.includes(norm(c.text)));

      if (!matched) {
        console.warn('[Vcom Helper] Choice mismatch:', rawReply, choices.map((c) => c.text));
        updateHudStatus('Choice mismatch');
        return false;
      }

      updateHudStatus(`Clicking: ${matched.text.slice(0, 20)}`);
      clickElementCleanly(matched.el);
      lastSolvedSignature = signature;

      for (let i = 0; i < 8; i++) {
        await sleep(250);
        if (await clickNextIfReady()) return true;
      }
      return true;
    }

    return false;
  }

  // ---------- 5. MINI CONTROL PILL (BOTTOM-LEFT) ----------
  function mountControlPill() {
    if (document.getElementById('vcom-helper-pill')) return;
    const pill = document.createElement('div');
    pill.id = 'vcom-helper-pill';
    Object.assign(pill.style, {
      position: 'fixed',
      bottom: '14px',
      left: '14px',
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
      <span id="vcom-helper-status" style="color:#a1a1aa;">${getApiKey() ? 'Ready' : 'Set API Key'}</span>
      <button id="vcom-toggle-btn" style="background:#16a34a;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">ON</button>
      <button id="vcom-key-btn" style="background:#2563eb;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">API Key</button>
    `;
    document.body.appendChild(pill);

    document.getElementById('vcom-toggle-btn').onclick = () => {
      botEnabled = !botEnabled;
      const btn = document.getElementById('vcom-toggle-btn');
      btn.textContent = botEnabled ? 'ON' : 'PAUSED';
      btn.style.background = botEnabled ? '#16a34a' : '#dc2626';
      updateHudStatus(botEnabled ? 'Resumed' : 'Paused');
    };

    document.getElementById('vcom-key-btn').onclick = () => {
      const current = getApiKey();
      const entered = prompt('Enter your Google Gemini API key (AIza...):', current);
      if (entered !== null) {
        GM_setValue('gemini_api_key', entered.trim());
        updateHudStatus(entered.trim() ? 'Key saved' : 'Set API Key');
      }
    };
  }

  function updateHudStatus(msg) {
    const statusEl = document.getElementById('vcom-helper-status');
    if (statusEl) statusEl.textContent = msg;
  }

  // ---------- 6. MAIN AUTOMATION LOOP ----------
  async function mainLoop() {
    mountControlPill();

    while (true) {
      await sleep(500);
      if (!botEnabled || isBusy) continue;

      try {
        isBusy = true;
        await solveCurrentChallengeSlide();
      } catch (err) {
        console.error('[Vcom Helper Error]', err);
        updateHudStatus((err.message || 'API error').slice(0, 26));
        await sleep(1500);
      } finally {
        isBusy = false;
      }
    }
  }

  mainLoop();
})();
