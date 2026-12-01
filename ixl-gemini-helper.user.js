// ==UserScript==
// @name         IXL Gemini Solver + Drag-Order + Verified Click + Sorry Broadcast
// @namespace    https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @version      3.7
// @description  Solves IXL multiple-choice, text input, and vertical drag-order questions via Gemini with verified DOM checks and Sorry Broadcast HUD
// @author       idk-beep
// @license      MIT
// @homepageURL  https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @supportURL   https://github.com/idk-beep/TamperMonkey-Assignment-Completers/issues
// @updateURL    https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/ixl-gemini-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/ixl-gemini-helper.user.js
// @match        *://*.ixl.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      generativelanguage.googleapis.com
// ==/UserScript==

(function () {
  'use strict';

  // ================= CONFIGURATION =================
  const DEFAULT_API_KEY = ''; // Optional: paste your AIza... key here, OR click "API Key" on the screen pill
  const GEMINI_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash'
  ];
  const MAX_MEMORY_IN_PROMPT = 8;
  // =================================================

  let botEnabled = true;
  let isBusy = false;
  let lastGuess = '';
  let lastQuestionFingerprint = '';
  let cachedFingerprint = '';
  let cachedAnswer = '';

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function getApiKey() {
    return (GM_getValue('gemini_api_key', '') || DEFAULT_API_KEY).trim();
  }

  // ---------- 1. PERSISTENT MISTAKE MEMORY ----------
  function loadMistakes() {
    try {
      const raw = GM_getValue('ixl_mistakes_log', '[]');
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  function saveMistake(entry) {
    const mistakes = loadMistakes();
    mistakes.push(entry);
    const trimmed = mistakes.slice(-50);
    GM_setValue('ixl_mistakes_log', JSON.stringify(trimmed));
    return mistakes.length;
  }

  function clearMistakes() {
    GM_setValue('ixl_mistakes_log', '[]');
  }

  function buildSystemPrompt() {
    const basePrompt = [
      'You are solving active IXL questions accurately.',
      'IXL LOGIC RULES:',
      "1. If a paragraph ends with an unexplained technical term or jargon (e.g., 'generalize the data'), prioritize an answer choice that defines or explains that term over a broader point already implied.",
      '2. Base your answer strictly on the active visible question and passage—ignore any leftover feedback text.',
      '3. Return ONLY the exact answer choice text, input value, or ordered items to submit. No explanation, no quotes, no markdown, no numbering.',
      "4. If there are multiple text inputs OR a vertical ordering/sequencing list, separate the values/items from top to bottom with ' | '."
    ].join('\n');

    const recent = loadMistakes().slice(-MAX_MEMORY_IN_PROMPT);
    if (recent.length === 0) return basePrompt;

    const memoryLines = ['\nPAST MISTAKES & IXL LOGIC TO FOLLOW (DO NOT REPEAT THESE ERRORS):'];
    recent.forEach((m, idx) => {
      memoryLines.push(
        `${idx + 1}. Question: ${(m.question || '').slice(0, 180)} | ` +
        `Wrong Guess: ${m.guess} | ` +
        `Correct: ${m.correct_answer} | ` +
        `Why: ${(m.explanation || '').slice(0, 220)}`
      );
    });

    return basePrompt + '\n' + memoryLines.join('\n');
  }

  // ---------- 2. GEMINI API CALL WITH AUTOMATIC FALLBACK ----------
  function callSingleGeminiModel(apiKey, model, systemPrompt, cleanHtml) {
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
              parts: [
                {
                  text: `Solve this active IXL question HTML and output ONLY the exact answer:\n\n${cleanHtml}`
                }
              ]
            }
          ],
          generationConfig: {
            thinkingConfig: { thinkingLevel }
          }
        }),
        timeout: 20000,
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

  async function askGeminiWithFallback(systemPrompt, cleanHtml) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Missing Gemini API key');

    let lastErr = null;
    for (const model of GEMINI_MODELS) {
      try {
        const shortName = model.replace('gemini-', '');
        updateHudStatus(`Asking ${shortName}...`);
        const answer = await callSingleGeminiModel(apiKey, model, systemPrompt, cleanHtml);
        if (answer) return answer;
      } catch (err) {
        lastErr = err;
        if ([404, 429, 500, 502, 503, 504].includes(err.status)) {
          console.warn(`[IXL Helper] ${model} unavailable (${err.status}), failing over...`);
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('All Gemini fallback models busy');
  }

  // ---------- 3. SAFE DOM CLEANER ----------
  function getCleanPracticeHTML() {
    const root =
      document.querySelector('section.practice .ixl-practice-crate') ||
      document.querySelector('section.practice');
    if (!root) return '';

    const hasVisibleSubmit = Array.from(document.querySelectorAll('section.practice button')).some(
      (b) => b.offsetParent !== null && b.innerText.trim().toLowerCase() === 'submit'
    );
    if (!hasVisibleSubmit) return '';

    const liveMarked = [];
    root.querySelectorAll('*').forEach((el) => {
      if (el.tagName === 'OPTION') return;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || el.hasAttribute('hidden')) {
        el.setAttribute('data-ixl-hidden', '1');
        liveMarked.push(el);
      }
    });

    const clone = root.cloneNode(true);
    liveMarked.forEach((el) => el.removeAttribute('data-ixl-hidden'));

    clone
      .querySelectorAll(
        '[data-ixl-hidden="1"], .practice-item-hidden, .feedback-view, .practice-stats, .stats-container, .smartscore-box, [class*="work-it-out"], [class*="skill-recommendation"], script, style, svg, img, noscript, [hidden]'
      )
      .forEach((el) => el.remove());

    clone.querySelectorAll('div, section').forEach((el) => {
      const txt = (el.textContent || '').trim();
      if (txt.startsWith('Work it out') && txt.includes('Not feeling ready yet?')) {
        el.remove();
      }
    });

    const seenBlocks = new Map();
    clone.querySelectorAll('div, p, blockquote').forEach((el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length > 180) {
        const firstMatch = seenBlocks.get(text);
        if (firstMatch) {
          if (!firstMatch.contains(el)) {
            el.remove();
          }
        } else {
          seenBlocks.set(text, el);
        }
      }
    });

    clone.querySelectorAll('*').forEach((el) => {
      const keepClass = typeof el.className === 'string' ? el.className : '';
      const keepType = el.getAttribute('type');
      const keepRole = el.getAttribute('role');
      [...el.attributes].forEach((attr) => el.removeAttribute(attr.name));
      if (keepClass) el.setAttribute('class', keepClass);
      if (keepType) el.setAttribute('type', keepType);
      if (keepRole) el.setAttribute('role', keepRole);
    });

    const html = clone.innerHTML.replace(/\s+/g, ' ').trim();
    const plainTextLen = (clone.textContent || '').replace(/\s+/g, ' ').trim().length;

    if (plainTextLen < 15 && !clone.querySelector('input, select, textarea')) {
      return '';
    }
    return html;
  }

  // ---------- 4. "SORRY BROADCAST" ON-SCREEN HUD ----------
  function showSorryBroadcast({ count, guess, correctAnswer, explanation }) {
    let banner = document.getElementById('ixl-sorry-broadcast');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'ixl-sorry-broadcast';
      Object.assign(banner.style, {
        position: 'fixed',
        top: '16px',
        right: '16px',
        width: '370px',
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

    const shortRule = esc((explanation || 'No explanation scraped').slice(0, 200));
    banner.style.opacity = '1';
    banner.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <strong style="color:#f87171;font-size:14px;letter-spacing:0.4px;">SORRY BROADCAST (#${count})</strong>
        <span style="background:#7f1d1d;color:#fecaca;padding:2px 6px;border-radius:4px;font-size:11px;">LOGGED</span>
      </div>
      <div style="margin-bottom:4px;"><span style="color:#a1a1aa;">Your guess:</span> <span style="color:#fca5a5;">${esc(guess)}</span></div>
      <div style="margin-bottom:6px;"><span style="color:#a1a1aa;">Correct:</span> <strong style="color:#4ade80;">${esc(correctAnswer)}</strong></div>
      <div style="color:#d4d4d8;font-size:12px;border-top:1px solid #27272a;padding-top:6px;margin-bottom:6px;">${shortRule}</div>
      <div style="color:#38bdf8;font-size:11px;font-weight:600;">Hitting "Got it" &amp; continuing...</div>
    `;

    clearTimeout(window.__sorryBroadcastTimer);
    window.__sorryBroadcastTimer = setTimeout(() => {
      if (banner) banner.style.opacity = '0';
    }, 9000);
  }

  // ---------- 5. DETECT "SORRY, INCORRECT..." & AUTO-CLICK "GOT IT" ----------
  function checkAndHandleSorry() {
    const incompleteBtn = Array.from(document.querySelectorAll('section.practice button')).find(
      (b) => b.offsetParent !== null && b.innerText.trim().toLowerCase() === 'go back'
    );
    if (incompleteBtn) {
      incompleteBtn.click();
      lastQuestionFingerprint = '';
      return true;
    }

    const feedback = document.querySelector('.feedback-view');
    if (!feedback || feedback.offsetParent === null) return false;

    const headerText = feedback.innerText || '';
    if (!headerText.toLowerCase().includes('sorry, incorrect')) return false;

    const questionEl = document.querySelector(
      'section.practice .question-component, section.practice .ixl-practice-crate'
    );
    const correctEl = feedback.querySelector('.correct-answer');
    const solveEl = feedback.querySelector('.solve-box');
    const yourAnsEl = feedback.querySelector('.your-answer, .incorrect-answer');

    const entry = {
      question: (questionEl?.innerText || '').trim().slice(0, 350),
      guess: (lastGuess || yourAnsEl?.innerText || 'Unknown').trim(),
      correct_answer: (correctEl?.innerText || '').trim(),
      explanation: (solveEl?.innerText || '').trim()
    };

    const totalCount = saveMistake(entry);
    updateHudStatus(`Logged mistake #${totalCount}`);

    showSorryBroadcast({
      count: totalCount,
      guess: entry.guess,
      correctAnswer: entry.correct_answer,
      explanation: entry.explanation
    });

    const buttons = Array.from(feedback.querySelectorAll('button'));
    const gotItBtn =
      buttons.find((b) => b.innerText.trim().toLowerCase() === 'got it') ||
      feedback.querySelector('button.crisp-button');

    if (gotItBtn) {
      gotItBtn.click();
    }

    lastGuess = '';
    lastQuestionFingerprint = '';
    cachedFingerprint = '';
    cachedAnswer = '';
    return true;
  }

  // ---------- 6. MOUSE / DRAG / KEYBOARD HELPERS ----------
  function dispatchCoordinateClick(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);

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

    if (typeof PointerEvent !== 'undefined') {
      el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mouseover', common));
    el.dispatchEvent(new MouseEvent('mouseenter', common));
    el.dispatchEvent(new MouseEvent('mousedown', common));

    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }

    if (typeof PointerEvent !== 'undefined') {
      el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
  }

  function dispatchAriaSelectKey(el) {
    if (!el) return;
    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
    const keyOpts = {
      key: ' ',
      code: 'Space',
      keyCode: 32,
      which: 32,
      bubbles: true,
      cancelable: true
    };
    el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    el.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    el.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
  }

  async function dragVerticalItemAbove(itemEl, targetItemEl) {
    const grabNode = itemEl.querySelector('.dragTile, .rich-text') || itemEl;
    const startRect = grabNode.getBoundingClientRect();
    const targetRect = targetItemEl.getBoundingClientRect();

    const startX = Math.round(startRect.left + startRect.width / 2);
    const startY = Math.round(startRect.top + startRect.height / 2);
    // Aim well above targetItemEl's vertical center so YUI3 sortable swaps the two nodes
    const endY = Math.round(targetRect.top + 8);

    const makeMouseOpts = (x, y, buttons) => ({
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons,
      which: buttons ? 1 : 0
    });

    grabNode.dispatchEvent(new MouseEvent('mouseover', makeMouseOpts(startX, startY, 0)));
    grabNode.dispatchEvent(new MouseEvent('mousedown', makeMouseOpts(startX, startY, 1)));
    await sleep(60);

    // Move in smooth increments so YUI3 DD registers drag start & over events
    const steps = 12;
    for (let s = 1; s <= steps; s++) {
      const progress = s / steps;
      const curX = startX + (s % 2 === 1 ? 5 : 0);
      const curY = Math.round(startY + (endY - startY) * progress);
      document.dispatchEvent(new MouseEvent('mousemove', makeMouseOpts(curX, curY, 1)));
      await sleep(30);
    }

    document.dispatchEvent(new MouseEvent('mouseup', makeMouseOpts(startX, endY, 0)));
    grabNode.dispatchEvent(new MouseEvent('mouseup', makeMouseOpts(startX, endY, 0)));
    // Wait for YUI3 drop transition and DOM settle before reading order
    await sleep(320);
  }

  async function moveVerticalItemWithKeys(itemEl, stepsUp, useSpaceToggle) {
    itemEl.focus({ preventScroll: true });
    await sleep(60);

    const fireKey = (key, code, keyCode) => {
      const opts = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true };
      itemEl.dispatchEvent(new KeyboardEvent('keydown', opts));
      itemEl.dispatchEvent(new KeyboardEvent('keyup', opts));
    };

    if (useSpaceToggle) {
      fireKey(' ', 'Space', 32);
      await sleep(80);
    }
    for (let i = 0; i < stepsUp; i++) {
      fireKey('ArrowUp', 'ArrowUp', 38);
      await sleep(90);
    }
    if (useSpaceToggle) {
      fireKey(' ', 'Space', 32);
      await sleep(150);
    }
  }

  async function solveVerticalOrderQuestion(container, rawAnswer) {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const stripNum = (s) => s.replace(/^\d+[\.\)\-:]\s*/, '').trim();

    container.scrollIntoView({ block: 'center' });
    await sleep(120);

    // Ignore temporary YUI3 drag-ghost clones (.yui3-dd-shim / .yui3-dd-dragging)
    const getItems = () =>
      Array.from(container.querySelectorAll('.vertical-order-items-item')).filter(
        (el) =>
          el.offsetParent !== null &&
          !el.classList.contains('yui3-dd-shim') &&
          !el.classList.contains('yui3-dd-dragging')
      );

    const initialItems = getItems();
    if (initialItems.length === 0) return false;

    const desiredParts = rawAnswer
      .split(/\s*\|\s*|\n+/)
      .map((s) => stripNum(s))
      .filter(Boolean);

    if (desiredParts.length !== initialItems.length) {
      console.warn('[IXL Helper] Vertical order count mismatch:', desiredParts.length, 'vs', initialItems.length);
      return false;
    }

    const matchesText = (elText, wantText) => {
      const a = clean(elText);
      const b = clean(wantText);
      if (a === b) return true;
      const ratio = Math.max(a.length, b.length) / Math.max(1, Math.min(a.length, b.length));
      return ratio <= 1.4 && (a.includes(b) || b.includes(a));
    };

    for (let targetIdx = 0; targetIdx < desiredParts.length; targetIdx++) {
      const want = desiredParts[targetIdx];
      let currentItems = getItems();
      let currentIdx = currentItems.findIndex((el) => matchesText(el.innerText, want));

      if (currentIdx === -1) {
        console.warn('[IXL Helper] Could not find draggable item for:', want);
        return false;
      }
      if (currentIdx === targetIdx) continue;

      const itemToMove = currentItems[currentIdx];
      const targetSlotItem = currentItems[targetIdx];

      // 1) Primary: YUI3 mouse drag-and-drop simulation
      await dragVerticalItemAbove(itemToMove, targetSlotItem);

      currentItems = getItems();
      currentIdx = currentItems.findIndex((el) => matchesText(el.innerText, want));

      // 2) Fallback A: Keyboard grab (Space + ArrowUp + Space)
      if (currentIdx > targetIdx) {
        await moveVerticalItemWithKeys(currentItems[currentIdx], currentIdx - targetIdx, true);
        currentItems = getItems();
        currentIdx = currentItems.findIndex((el) => matchesText(el.innerText, want));
      }

      // 3) Fallback B: Direct ArrowUp navigation
      if (currentIdx > targetIdx) {
        await moveVerticalItemWithKeys(currentItems[currentIdx], currentIdx - targetIdx, false);
      }
    }

    await sleep(200);

    // Verify final DOM order matches Gemini's sequence before clicking Submit
    const finalItems = getItems();
    const allMatched = desiredParts.every((want, idx) => matchesText(finalItems[idx]?.innerText, want));
    if (!allMatched) {
      console.warn(
        '[IXL Helper] Drag-order verification failed. Current order:',
        finalItems.map((el) => el.innerText.trim())
      );
      return false;
    }

    return true;
  }

  // ---------- 7. UNIFIED SUBMISSION ROUTER ----------
  async function submitAnswerOnPage(rawAnswer) {
    const section = document.querySelector('section.practice');
    if (!section) return false;

    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const target = clean(rawAnswer);
    if (!target) return false;

    const isVisibleActive = (el) =>
      el &&
      el.offsetParent !== null &&
      !el.closest('.practice-item-hidden') &&
      !el.closest('.feedback-view') &&
      !el.closest('[class*="work-it-out"]') &&
      !el.closest('[class*="skill-recommendation"]');

    // A) Check for Vertical Drag-and-Drop Ordering widget first
    const verticalOrderContainer = Array.from(
      section.querySelectorAll('.vertical-order-items-container')
    ).find(isVisibleActive);

    if (verticalOrderContainer) {
      const sortedOk = await solveVerticalOrderQuestion(verticalOrderContainer, rawAnswer);
      if (!sortedOk) return false;
    } else {
      // B) Multiple-choice SelectableTile / ARIA options
      const choiceSelectors = [
        '[data-testid="SelectableTile"]',
        '.SelectableTile',
        '[role="radio"]',
        '[role="option"]',
        '[role="checkbox"]',
        '[aria-checked]',
        'div[tabindex="0"]',
        'label'
      ];

      const candidates = Array.from(section.querySelectorAll(choiceSelectors.join(',')))
        .filter(isVisibleActive)
        .filter((el) => {
          const txt = clean(el.innerText);
          return txt.length > 0 && txt !== 'submit' && !txt.startsWith('work it out');
        });

      if (candidates.length > 0) {
        let matches = candidates.filter((el) => clean(el.innerText) === target);

        if (matches.length === 0) {
          matches = candidates.filter((el) => {
            const txt = clean(el.innerText);
            if (txt.length < 3) return false;
            const lengthRatio = Math.max(txt.length, target.length) / Math.min(txt.length, target.length);
            return lengthRatio <= 1.6 && (txt.includes(target) || target.includes(txt));
          });
        }

        if (matches.length === 0) {
          console.warn('[IXL Helper] No matching option for:', rawAnswer);
          return false;
        }

        const rawMatch = matches[0];
        const tile =
          rawMatch.closest('[data-testid="SelectableTile"], .SelectableTile, [role="radio"], [role="option"], [role="checkbox"], [aria-checked]') ||
          rawMatch;

        const isAlreadySelected = () =>
          tile.getAttribute('aria-checked') === 'true' ||
          tile.getAttribute('aria-selected') === 'true' ||
          Boolean(tile.querySelector('input:checked'));

        if (!isAlreadySelected()) {
          const beforeClass = tile.className;
          const beforeBg = window.getComputedStyle(tile).backgroundColor;

          const clickTarget = tile.querySelector('.rich-text, .TileSkinBare') || tile;
          dispatchCoordinateClick(clickTarget);
          await sleep(200);

          if (!isAlreadySelected() && tile.className === beforeClass && window.getComputedStyle(tile).backgroundColor === beforeBg) {
            dispatchAriaSelectKey(tile);
            await sleep(200);
          }

          const selectedNow =
            isAlreadySelected() ||
            tile.className !== beforeClass ||
            window.getComputedStyle(tile).backgroundColor !== beforeBg;

          if (!selectedNow) {
            console.warn('[IXL Helper] Tile selection did not register; aborting Submit.', tile);
            return false;
          }
        }
      } else {
        // C) Text / number inputs
        const inputs = Array.from(
          section.querySelectorAll('input[type="text"], input[type="number"], input:not([type])')
        ).filter(isVisibleActive);

        if (inputs.length === 0) {
          console.warn('[IXL Helper] No clickable choices or text inputs found.');
          return false;
        }

        const parts = rawAnswer.includes('|')
          ? rawAnswer.split('|').map((s) => s.trim())
          : [rawAnswer.trim()];

        inputs.forEach((inp, idx) => {
          const val = parts[idx] !== undefined ? parts[idx] : parts[0];
          inp.focus();
          inp.value = val;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await sleep(200);
      }
    }

    const submitBtn = Array.from(section.querySelectorAll('button'))
      .filter(isVisibleActive)
      .find((b) => clean(b.innerText) === 'submit');

    if (submitBtn) {
      dispatchCoordinateClick(submitBtn);
      return true;
    }
    return false;
  }

  // ---------- 8. MINI CONTROL PILL ----------
  function mountControlPill() {
    if (document.getElementById('ixl-helper-pill')) return;
    const pill = document.createElement('div');
    pill.id = 'ixl-helper-pill';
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
      <span id="ixl-helper-status" style="color:#a1a1aa;">${getApiKey() ? 'Ready' : 'Set API Key'}</span>
      <button id="ixl-toggle-btn" style="background:#16a34a;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">ON</button>
      <button id="ixl-key-btn" style="background:#2563eb;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">API Key</button>
      <button id="ixl-clear-btn" style="background:#27272a;color:#d4d4d8;border:1px solid #3f3f46;border-radius:5px;padding:4px 8px;cursor:pointer;">Clear Log (${loadMistakes().length})</button>
    `;
    document.body.appendChild(pill);

    document.getElementById('ixl-toggle-btn').onclick = () => {
      botEnabled = !botEnabled;
      const btn = document.getElementById('ixl-toggle-btn');
      btn.textContent = botEnabled ? 'ON' : 'PAUSED';
      btn.style.background = botEnabled ? '#16a34a' : '#dc2626';
      updateHudStatus(botEnabled ? 'Resumed' : 'Paused');
    };

    document.getElementById('ixl-key-btn').onclick = () => {
      const current = getApiKey();
      const entered = prompt('Enter your Google Gemini API key (AIza...):', current);
      if (entered !== null) {
        GM_setValue('gemini_api_key', entered.trim());
        updateHudStatus(entered.trim() ? 'Key saved' : 'Set API Key');
      }
    };

    document.getElementById('ixl-clear-btn').onclick = () => {
      clearMistakes();
      document.getElementById('ixl-clear-btn').textContent = 'Clear Log (0)';
      updateHudStatus('Memory cleared');
    };
  }

  function updateHudStatus(msg) {
    const statusEl = document.getElementById('ixl-helper-status');
    const clearBtn = document.getElementById('ixl-clear-btn');
    if (statusEl) statusEl.textContent = msg;
    if (clearBtn) clearBtn.textContent = `Clear Log (${loadMistakes().length})`;
  }

  // ---------- 9. MAIN AUTOMATION LOOP ----------
  async function mainLoop() {
    mountControlPill();

    while (true) {
      await sleep(850);
      if (!botEnabled || isBusy) continue;

      if (!getApiKey()) {
        updateHudStatus('Click "API Key"');
        continue;
      }

      try {
        isBusy = true;

        if (checkAndHandleSorry()) {
          await sleep(1300);
          continue;
        }

        const cleanHtml = getCleanPracticeHTML();
        if (!cleanHtml || cleanHtml.length < 40) continue;

        const fingerprint = cleanHtml.slice(0, 300);
        if (fingerprint === lastQuestionFingerprint) continue;

        let answer = '';
        if (fingerprint === cachedFingerprint && cachedAnswer) {
          answer = cachedAnswer;
        } else {
          const systemPrompt = buildSystemPrompt();
          answer = await askGeminiWithFallback(systemPrompt, cleanHtml);
          if (answer) {
            cachedFingerprint = fingerprint;
            cachedAnswer = answer;
          }
        }

        if (!answer) {
          updateHudStatus('Empty answer');
          continue;
        }

        updateHudStatus(`Applying: ${answer.slice(0, 22)}...`);
        const submitted = await submitAnswerOnPage(answer);
        if (submitted) {
          lastGuess = answer;
          lastQuestionFingerprint = fingerprint;
          updateHudStatus('Submitted');
          await sleep(1400);
        } else {
          updateHudStatus('Action failed - retrying');
          await sleep(1200);
        }
      } catch (err) {
        console.error('[IXL Helper Error]', err);
        const shortErr = (err.message || 'API error').slice(0, 28);
        updateHudStatus(shortErr);
        await sleep(2000);
      } finally {
        isBusy = false;
      }
    }
  }

  mainLoop();
})();
