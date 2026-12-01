// ==UserScript==
// @name         CommonLit Gemini Solver + Highlighter + Auto-Annotator
// @namespace    https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @version      1.3
// @description  Solves CommonLit Guided Reading (newest unlocked in-passage Q marker) & Assessment questions, and highlights/annotates passages
// @author       idk-beep
// @license      MIT
// @homepageURL  https://github.com/idk-beep/TamperMonkey-Assignment-Completers
// @supportURL   https://github.com/idk-beep/TamperMonkey-Assignment-Completers/issues
// @updateURL    https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/commonlit-gemini-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/commonlit-gemini-helper.user.js
// @match        *://*.commonlit.org/*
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

  let botEnabled = false;
  let isBusy = false;
  let lastSolvedSignature = '';
  const solvedGuidedNumbers = new Set();

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function getApiKey() {
    return (GM_getValue('gemini_api_key', '') || DEFAULT_API_KEY).trim();
  }

  // ---------- 1. GEMINI API CALL WITH AUTOMATIC FALLBACK ----------
  function callSingleGeminiModel(apiKey, model, systemPrompt, userPrompt, jsonMode = false) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const thinkingLevel = model === 'gemini-3.8-flash' ? 'LOW' : 'MINIMAL';

    const generationConfig = {
      thinkingConfig: { thinkingLevel }
    };
    if (jsonMode) {
      generationConfig.responseMimeType = 'application/json';
    }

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
          generationConfig
        }),
        timeout: 25000,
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
            text = text.replace(/^```json\s*|\s*```$/gi, '').replace(/^[`"' \n]+|[`"' \n]+$/g, '');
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

  async function askGeminiWithFallback(systemPrompt, userPrompt, jsonMode = false) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Missing Gemini API key');

    let lastErr = null;
    for (const model of GEMINI_MODELS) {
      try {
        const shortName = model.replace('gemini-', '');
        updateHudStatus(`Asking ${shortName}...`);
        const reply = await callSingleGeminiModel(apiKey, model, systemPrompt, userPrompt, jsonMode);
        if (reply) return reply;
      } catch (err) {
        lastErr = err;
        if ([404, 429, 500, 502, 503, 504].includes(err.status)) {
          console.warn(`[CommonLit Helper] ${model} unavailable (${err.status}), failing over...`);
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('All Gemini fallback models busy');
  }

  // ---------- 2. PASSAGE & PROMPT SCRAPER ----------
  function extractFullPassageData() {
    const title = (document.querySelector('[data-test="text-title"]')?.innerText || '').trim();
    const intro = (document.querySelector('.student-intro')?.innerText || '').trim();
    const taskPrompt = (
      document.querySelector('[data-test="annotation-task-line"], .annotation-task-text')?.innerText ||
      'Highlight key details, main ideas, and literary devices.'
    ).trim();

    const lines = [];
    document.querySelectorAll('.cl-text__excerpt .cl-text__excerpt-line').forEach((p) => {
      const clone = p.cloneNode(true);
      clone.querySelectorAll('button.cfu-marker, .cl-text__excerpt-line-number').forEach((b) => b.remove());
      const lineNum = (p.querySelector('.cl-text__excerpt-line-number')?.innerText || '').trim();
      const txt = clone.innerText.replace(/\s+/g, ' ').trim();
      if (txt) {
        lines.push(lineNum ? `${lineNum} ${txt}` : txt);
      }
    });

    return {
      title,
      intro,
      taskPrompt,
      fullText: lines.join('\n')
    };
  }

  // ---------- 3. REACT INPUT & COORDINATE CLICK HELPERS ----------
  function setReactNativeValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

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
      el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mousedown', common));
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    if (typeof PointerEvent !== 'undefined') {
      el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
  }

  // ---------- 4. TEXT SELECTION + COLOR HIGHLIGHT + ANNOTATE ----------
  function selectExactQuoteInPassage(quote) {
    const excerpt = document.querySelector('.cl-text__excerpt');
    if (!excerpt || !quote) return null;

    const walker = document.createTreeWalker(excerpt, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (
          parent.closest('button.cfu-marker') ||
          parent.closest('.cl-text__excerpt-line-number') ||
          parent.closest('.cl-text__excerpt-image-container') ||
          parent.closest('.cl-text__excerpt-permissions-container')
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return node.nodeValue.trim().length > 0
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      }
    });

    const segments = [];
    let combined = '';
    let n;
    while ((n = walker.nextNode())) {
      const start = combined.length;
      const text = n.nodeValue;
      combined += text + ' ';
      segments.push({ node: n, start, end: start + text.length });
    }

    const norm = (s) => s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
    const target = norm(quote);
    const haystack = norm(combined);

    let matchIdx = haystack.indexOf(target);
    if (matchIdx === -1 && target.length > 22) {
      matchIdx = haystack.indexOf(target.slice(0, 22));
    }
    if (matchIdx === -1) return null;

    let rawStart = combined.toLowerCase().indexOf(quote.trim().slice(0, 18).toLowerCase());
    if (rawStart === -1) rawStart = matchIdx;
    const rawEnd = Math.min(combined.length - 1, rawStart + quote.trim().length);

    let startNode = null;
    let startOffset = 0;
    let endNode = null;
    let endOffset = 0;

    for (const seg of segments) {
      if (!startNode && rawStart >= seg.start && rawStart <= seg.end) {
        startNode = seg.node;
        startOffset = Math.max(0, rawStart - seg.start);
      }
      if (rawEnd >= seg.start && rawEnd <= seg.end + 1) {
        endNode = seg.node;
        endOffset = Math.min(seg.node.nodeValue.length, Math.max(0, rawEnd - seg.start));
      }
    }

    if (!startNode || !endNode) return null;

    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);

    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const targetEl = startNode.parentElement;
    if (targetEl) {
      targetEl.scrollIntoView({ block: 'center', behavior: 'instant' });
      const updatedRect = range.getBoundingClientRect();
      const upOpts = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: Math.round(updatedRect.right),
        clientY: Math.round(updatedRect.bottom),
        button: 0,
        buttons: 0
      };
      targetEl.dispatchEvent(new MouseEvent('mouseup', upOpts));
      document.dispatchEvent(new MouseEvent('mouseup', upOpts));
    }

    return range;
  }

  async function applyHighlightColor(colorLabel = 'Yellow highlight') {
    const annotator = document.querySelector('.annotator');
    if (!annotator || annotator.offsetParent === null) return false;

    const highlightToggle = annotator.querySelector('button[aria-label="Select highlight color"], .dropdown-toggle-button');
    if (!highlightToggle) return false;

    dispatchCoordinateClick(highlightToggle);
    await sleep(300);

    const menuItems = Array.from(
      document.querySelectorAll('.annotator .dropdown-menu button.dropdown-menu-item, [data-test="dropdown-menu-items"] button')
    ).filter((b) => b.offsetParent !== null);

    const chosenBtn =
      menuItems.find((b) => b.innerText.trim().toLowerCase() === colorLabel.toLowerCase()) ||
      menuItems.find((b) => b.innerText.trim().toLowerCase().includes('yellow'));

    if (chosenBtn) {
      dispatchCoordinateClick(chosenBtn);
      await sleep(350);
      return true;
    }
    return false;
  }

  async function runHighlightAndAnnotate() {
    if (isBusy) return;
    if (!getApiKey()) {
      updateHudStatus('Click "API Key"');
      return;
    }

    const passage = extractFullPassageData();
    if (!passage.fullText) {
      updateHudStatus('No passage found');
      return;
    }

    isBusy = true;
    try {
      const sysPrompt = [
        'You are a high school student highlighting and annotating a CommonLit reading passage.',
        'Return ONLY valid JSON: an array of 4 to 5 objects for the most important parts of the text.',
        'Each object must have:',
        '- "quote": exact verbatim substring from the text (4 to 14 words long, on a single line if possible, without line numbers)',
        '- "color": one of "Yellow highlight", "Green highlight", or "Blue highlight"',
        '- "note": a concise, natural 1-sentence student annotation explaining why it is important or answering the prompt (leave "" on 1 or 2 items if you want pure highlights without notes)'
      ].join('\n');

      const userPrompt = [
        `Title: ${passage.title}`,
        `Teacher Annotation Task: ${passage.taskPrompt}`,
        `Passage:\n${passage.fullText}`,
        '\nOutput JSON array [{"quote": "...", "color": "Yellow highlight", "note": "..."}]:'
      ].join('\n\n');

      const rawJson = await askGeminiWithFallback(sysPrompt, userPrompt, true);
      const items = JSON.parse(rawJson);

      if (!Array.isArray(items) || items.length === 0) {
        updateHudStatus('Nothing generated');
        return;
      }

      let highlightedCount = 0;
      let noteCount = 0;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item?.quote) continue;

        updateHudStatus(`Marking ${i + 1}/${items.length}...`);
        const range = selectExactQuoteInPassage(item.quote);
        if (!range) {
          console.warn('[CommonLit Helper] Quote not matched in DOM:', item.quote);
          continue;
        }

        await sleep(400);

        const didHighlight = await applyHighlightColor(item.color || 'Yellow highlight');
        if (didHighlight) {
          highlightedCount++;
        }

        if (item.note && item.note.trim().length > 0) {
          await sleep(250);
          selectExactQuoteInPassage(item.quote);
          await sleep(350);

          const annotator = document.querySelector('.annotator');
          const annotateBtn = annotator
            ? Array.from(annotator.querySelectorAll('button')).find(
                (b) => b.offsetParent !== null && b.innerText.trim().toLowerCase() === 'annotate'
              )
            : null;

          if (annotateBtn) {
            dispatchCoordinateClick(annotateBtn);
            await sleep(400);

            const noteBox = document.querySelector('textarea[id^="editing-note-"], .annotator textarea');
            if (noteBox) {
              noteBox.focus();
              setReactNativeValue(noteBox, item.note.trim());
              await sleep(250);

              const doneBtn = Array.from(
                (noteBox.closest('.annotator') || document).querySelectorAll('button')
              ).find((b) => b.offsetParent !== null && b.innerText.trim().toLowerCase() === 'done');

              if (doneBtn) {
                dispatchCoordinateClick(doneBtn);
                noteCount++;
                await sleep(450);
              }
            }
          }
        }
      }

      window.getSelection()?.removeAllRanges();
      updateHudStatus(`${highlightedCount} highlights, ${noteCount} notes`);
    } catch (err) {
      console.error('[CommonLit Annotator Error]', err);
      updateHudStatus((err.message || 'Highlight error').slice(0, 26));
    } finally {
      isBusy = false;
    }
  }

  // ---------- 5. GUIDED READING (IN-PASSAGE Q1..Qn) & ASSESSMENT SOLVER ----------
  function getActiveGuidedQuestionNumber(sidebar) {
    if (!sidebar) return null;
    const numText = sidebar.querySelector('.cl-cfus__numbering')?.innerText || '';
    const match = numText.match(/Question\s+(\d+)\s+of\s+\d+/i);
    return match ? parseInt(match[1], 10) : null;
  }

  function isGuidedSidebarQuestionCompleted(sidebar) {
    if (!sidebar) return true;
    // "Great work! Continue reading to answer the Qx question." banner is visible
    if (sidebar.querySelector('button.intro-cfu, [role="alert"], .cl-alert-message')) return true;

    const activeQNum = getActiveGuidedQuestionNumber(sidebar);
    if (activeQNum && solvedGuidedNumbers.has(activeQNum)) return true;

    const optionBtns = Array.from(
      sidebar.querySelectorAll('button.answer-select-btn, button[data-test^="cfu-input-"]')
    ).filter((b) => b.offsetParent !== null);

    if (optionBtns.length === 0) return true;

    // Once answered correctly, CommonLit disables the answer buttons or adds a check/correct class
    const anyLockedOrChecked = optionBtns.some(
      (b) =>
        b.disabled ||
        b.getAttribute('aria-disabled') === 'true' ||
        /correct|selected|disabled|answered/i.test(b.className) ||
        b.querySelector('svg[data-icon*="check"]')
    );
    return anyLockedOrChecked;
  }

  function clickInPassageGuidedMarkerIfNeeded() {
    // Do not touch passage markers if Assessment Questions are open
    if (document.querySelector('.quiz-questions-container')) return false;

    const sidebar = document.querySelector('.question-sidebar-content');
    const activeQNum = getActiveGuidedQuestionNumber(sidebar);

    // If a Guided Reading question is currently open AND still unanswered, let the solver answer it first
    if (activeQNum && !isGuidedSidebarQuestionCompleted(sidebar)) {
      return false;
    }

    // All previously unlocked markers keep tabindex="0", while future locked ones have tabindex="-1".
    // Therefore, the NEWEST unlocked question is always the LAST marker with tabindex="0".
    const unlockedMarkers = Array.from(
      document.querySelectorAll('.cl-text__excerpt button.cfu-marker, button[data-test^="internal-cfu-"]')
    ).filter(
      (b) =>
        b.offsetParent !== null &&
        !b.disabled &&
        b.getAttribute('aria-disabled') !== 'true' &&
        b.getAttribute('tabindex') === '0'
    );

    if (unlockedMarkers.length === 0) return false;

    const newestMarker = unlockedMarkers[unlockedMarkers.length - 1];
    const markerLabel = newestMarker.innerText.trim(); // e.g. "Q2", "Q3", "Q4"
    const markerNumMatch = markerLabel.match(/Q(\d+)/i);
    const markerNum = markerNumMatch ? parseInt(markerNumMatch[1], 10) : null;

    // If the newest unlocked marker in the passage is ALREADY open in the sidebar (and already solved), wait for next unlock
    if (markerNum && markerNum === activeQNum && isGuidedSidebarQuestionCompleted(sidebar)) {
      return false;
    }

    newestMarker.scrollIntoView({ block: 'center', behavior: 'instant' });
    updateHudStatus(`Opening ${markerLabel}...`);
    dispatchCoordinateClick(newestMarker);
    return true;
  }

  async function solveAssessmentQuestion(sidebar) {
    const quizContainer = sidebar.querySelector('.quiz-questions-container');
    if (!quizContainer || quizContainer.offsetParent === null) return false;

    const activePanel =
      Array.from(quizContainer.querySelectorAll('[role="tabpanel"]')).find(
        (p) => !p.hasAttribute('hidden') && p.offsetParent !== null
      ) || quizContainer;

    const qBody = activePanel.querySelector('[data-test="question-content-body"]');
    if (!qBody) return false;

    const questionText = qBody.innerText.replace(/\s+/g, ' ').trim();
    if (!questionText) return false;

    const answerLis = Array.from(activePanel.querySelectorAll('ol.cl-tdq-answers li')).filter(
      (li) => li.offsetParent !== null
    );

    const textArea = Array.from(activePanel.querySelectorAll('textarea')).find(
      (t) => t.offsetParent !== null && !t.id.startsWith('editing-note-')
    );

    if (answerLis.length === 0 && !textArea) return false;

    const options = answerLis.map((li, i) => {
      const radio = li.querySelector('input[type="radio"]');
      const label = li.querySelector('label');
      const rawTxt = (label?.innerText || li.innerText).replace(/\s+/g, ' ').trim();
      const letter = (radio?.value || String.fromCharCode(65 + i)).toUpperCase();
      const cleanTxt = rawTxt.replace(/^[A-D][\.\)\:]\s*/i, '').trim();
      return { li, radio, label, letter, cleanTxt, fullLabel: `${letter}. ${cleanTxt}` };
    });

    const signature = `ASSESS::${questionText}::${options.map((o) => o.fullLabel).join('|')}`;
    if (signature === lastSolvedSignature) return false;

    const passage = extractFullPassageData();

    if (options.length > 0) {
      const sysPrompt = [
        'You are solving a CommonLit Assessment multiple-choice question.',
        'Read the full passage carefully, paying close attention to any cited line/paragraph numbers.',
        'Return ONLY the exact text of the single best answer choice (without the A./B./C./D. prefix). No explanation, no quotes.'
      ].join('\n');

      const userPrompt = [
        `Title: ${passage.title}`,
        `Context: ${passage.intro}`,
        `Full Passage:\n${passage.fullText}`,
        `Question: ${questionText}`,
        `Choices:\n${options.map((o) => o.fullLabel).join('\n')}`,
        '\nOutput ONLY the exact text of the correct choice:'
      ].join('\n\n');

      const rawAnswer = await askGeminiWithFallback(sysPrompt, userPrompt, false);
      const norm = (s) => s.replace(/^[A-D][\.\)\:]\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
      const target = norm(rawAnswer);

      let chosen =
        options.find((o) => norm(o.cleanTxt) === target) ||
        options.find((o) => o.letter.toLowerCase() === target) ||
        options.find((o) => norm(o.cleanTxt).includes(target) || target.includes(norm(o.cleanTxt)));

      if (!chosen) {
        console.warn('[CommonLit Helper] Assessment choice mismatch:', rawAnswer);
        updateHudStatus('Choice mismatch');
        return false;
      }

      updateHudStatus(`Selecting ${chosen.letter}...`);

      if (chosen.label) {
        dispatchCoordinateClick(chosen.label);
        await sleep(150);
      }
      if (chosen.radio && !chosen.radio.checked) {
        dispatchCoordinateClick(chosen.radio);
        await sleep(150);
      }
      if (chosen.radio && !chosen.radio.checked) {
        chosen.radio.checked = true;
        chosen.radio.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(150);
      }

      if (chosen.radio && !chosen.radio.checked) {
        console.warn('[CommonLit Helper] Radio input failed to check; aborting Save & Next.');
        updateHudStatus('Radio click failed');
        return false;
      }

      lastSolvedSignature = signature;
      await sleep(350);

      const saveNextBtn = Array.from(
        sidebar.querySelectorAll('.cl-tdq-btn-container button, button.cl-primary-btn')
      ).find((b) => {
        const t = b.innerText.replace(/\s+/g, ' ').trim().toLowerCase();
        return (
          b.offsetParent !== null &&
          !b.disabled &&
          b.getAttribute('aria-disabled') !== 'true' &&
          (t.includes('save & next') || t.includes('save and next') || t === 'submit' || t === 'next')
        );
      });

      if (saveNextBtn) {
        updateHudStatus('Saving & advancing...');
        dispatchCoordinateClick(saveNextBtn);
        await sleep(750);
      }

      return true;
    }

    if (textArea) {
      const sysPrompt = [
        'You are a high school student answering a CommonLit Assessment short-answer question.',
        'Write a clear, natural 2-to-4 sentence response using specific textual evidence from the passage. Do not use bullet points or robotic phrasing.'
      ].join('\n');

      const userPrompt = [
        `Title: ${passage.title}`,
        `Full Passage:\n${passage.fullText}`,
        `Short Answer Prompt: ${questionText}`,
        '\nWrite your response:'
      ].join('\n\n');

      const writtenReply = await askGeminiWithFallback(sysPrompt, userPrompt, false);
      if (!writtenReply) return false;

      textArea.focus();
      setReactNativeValue(textArea, writtenReply.trim());
      lastSolvedSignature = signature;
      await sleep(400);

      const saveNextBtn = Array.from(
        sidebar.querySelectorAll('.cl-tdq-btn-container button, button.cl-primary-btn')
      ).find((b) => {
        const t = b.innerText.replace(/\s+/g, ' ').trim().toLowerCase();
        return (
          b.offsetParent !== null &&
          !b.disabled &&
          (t.includes('save & next') || t.includes('save and next') || t === 'submit' || t === 'next')
        );
      });
      if (saveNextBtn) {
        dispatchCoordinateClick(saveNextBtn);
        await sleep(750);
      }

      updateHudStatus('Saved short answer');
      return true;
    }

    return false;
  }

  async function solveGuidedReadingQuestion(sidebar) {
    if (sidebar.querySelector('.quiz-questions-container')) return false;
    if (isGuidedSidebarQuestionCompleted(sidebar)) return false;

    const qBody = sidebar.querySelector('[data-test="question-content-body"], .cl-cfu');
    if (!qBody) return false;

    const questionText = qBody.innerText.replace(/\s+/g, ' ').trim();
    if (!questionText) return false;

    const optionBtns = Array.from(
      sidebar.querySelectorAll('button.answer-select-btn, button[data-test^="cfu-input-"]')
    ).filter((b) => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true');

    if (optionBtns.length === 0) return false;

    const activeQNum = getActiveGuidedQuestionNumber(sidebar);
    const optionsList = optionBtns.map((btn, i) => {
      const letter = String.fromCharCode(65 + i);
      const txt = (btn.querySelector('.answer')?.innerText || btn.innerText).replace(/\s+/g, ' ').trim();
      return `${letter}) ${txt}`;
    });

    const signature = `GUIDED::${activeQNum}::${questionText}::${optionsList.join('|')}`;
    if (signature === lastSolvedSignature) return false;

    const passage = extractFullPassageData();

    const sysPrompt = [
      'You are solving a CommonLit Guided Reading multiple-choice question.',
      'Read the full passage carefully.',
      'Return ONLY the exact text of the single best answer choice (without the A/B/C/D prefix). No explanation, no quotes.'
    ].join('\n');

    const userPrompt = [
      `Title: ${passage.title}`,
      `Context: ${passage.intro}`,
      `Full Passage:\n${passage.fullText}`,
      `Question: ${questionText}`,
      `Choices:\n${optionsList.join('\n')}`,
      '\nOutput ONLY the exact text of the correct choice:'
    ].join('\n\n');

    const rawAnswer = await askGeminiWithFallback(sysPrompt, userPrompt, false);
    const clean = (s) => s.replace(/^[A-D][\)\.\:]\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const target = clean(rawAnswer);

    let matchedBtn =
      optionBtns.find((btn) => clean(btn.querySelector('.answer')?.innerText || btn.innerText) === target) ||
      optionBtns.find((btn) => {
        const txt = clean(btn.querySelector('.answer')?.innerText || btn.innerText);
        return txt.includes(target) || target.includes(txt);
      });

    if (!matchedBtn) {
      console.warn('[CommonLit Helper] Guided choice mismatch:', rawAnswer);
      updateHudStatus('Choice mismatch');
      return false;
    }

    updateHudStatus(`Clicking Q${activeQNum || ''}: ${target.slice(0, 18)}...`);
    dispatchCoordinateClick(matchedBtn);
    lastSolvedSignature = signature;
    if (activeQNum) {
      solvedGuidedNumbers.add(activeQNum);
    }
    await sleep(800);
    return true;
  }

  // ---------- 6. MINI CONTROL PILL ----------
  function mountControlPill() {
    if (document.getElementById('cl-helper-pill')) return;
    const pill = document.createElement('div');
    pill.id = 'cl-helper-pill';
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
      <span id="cl-helper-status" style="color:#a1a1aa;">${getApiKey() ? 'Ready' : 'Set API Key'}</span>
      <button id="cl-toggle-btn" style="background:#dc2626;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">PAUSED</button>
      <button id="cl-annotate-btn" style="background:#7c3aed;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">Highlight &amp; Annotate</button>
      <button id="cl-key-btn" style="background:#2563eb;color:#fff;border:none;border-radius:5px;padding:4px 8px;cursor:pointer;font-weight:600;">API Key</button>
    `;
    document.body.appendChild(pill);

    document.getElementById('cl-toggle-btn').onclick = () => {
      botEnabled = !botEnabled;
      const btn = document.getElementById('cl-toggle-btn');
      btn.textContent = botEnabled ? 'ON' : 'PAUSED';
      btn.style.background = botEnabled ? '#16a34a' : '#dc2626';
      updateHudStatus(botEnabled ? 'Solving...' : 'Paused');
    };

    document.getElementById('cl-annotate-btn').onclick = () => {
      runHighlightAndAnnotate();
    };

    document.getElementById('cl-key-btn').onclick = () => {
      const current = getApiKey();
      const entered = prompt('Enter your Google Gemini API key (AIza...):', current);
      if (entered !== null) {
        GM_setValue('gemini_api_key', entered.trim());
        updateHudStatus(entered.trim() ? 'Key saved' : 'Set API Key');
      }
    };
  }

  function updateHudStatus(msg) {
    const statusEl = document.getElementById('cl-helper-status');
    if (statusEl) statusEl.textContent = msg;
  }

  // ---------- 7. MAIN AUTOMATION LOOP ----------
  async function mainLoop() {
    mountControlPill();

    while (true) {
      await sleep(900);
      if (!botEnabled || isBusy) continue;

      if (!getApiKey()) {
        updateHudStatus('Click "API Key"');
        continue;
      }

      try {
        isBusy = true;

        const sidebar =
          document.querySelector('.question-sidebar-content') ||
          document.querySelector('[data-test="question-sidebar"]');

        if (sidebar && sidebar.offsetParent !== null) {
          // 1) Solve Assessment Questions (radio inputs + Save & Next)
          const solvedAssessment = await solveAssessmentQuestion(sidebar);
          if (solvedAssessment) {
            await sleep(1100);
            continue;
          }

          // 2) Solve active Guided Reading Question
          const solvedGuided = await solveGuidedReadingQuestion(sidebar);
          if (solvedGuided) {
            await sleep(1100);
            continue;
          }
        }

        // 3) Click the NEWEST unlocked Q1..Qn button inside the passage
        const openedMarker = clickInPassageGuidedMarkerIfNeeded();
        if (openedMarker) {
          await sleep(1000);
        }
      } catch (err) {
        console.error('[CommonLit Helper Error]', err);
        updateHudStatus((err.message || 'API error').slice(0, 26));
        await sleep(2000);
      } finally {
        isBusy = false;
      }
    }
  }

  mainLoop();
})();
