# Tampermonkey Study Helpers (Gemini API) 

Work in Progress: This repository is actively growing as I get new assignments across different school platforms. Expect rough edges on unsupported widgets, feedback, bug reports, and pull requests are heavily appreciated!

Open-source Tampermonkey userscripts for **CommonLit**, **Gimkit**, **IXL**, and **Vocabulary.com** powered by your own **FREE** Google Gemini API key, featuring a floating control pill (`ON / PAUSED` + **local** API key storage).

---

## Included Scripts & What Currently Works

### 📖 CommonLit (`commonlit-gemini-helper.user.js`)
* **Guided Reading (`Q1..Qn`):** Automatically clicks the newest unlocked in-passage question marker and selects the best multiple-choice answer
* **Assessment Questions:** Solves both multiple-choice (`Save & Next`) and short-answer written responses using full passage context and line numbers
* **Auto-Highlighter & Annotator:** One-click **Highlight & Annotate** button that selects key quotes in the passage, applies color highlights, and writes student annotations matched to the teacher prompt

### 🎮 Gimkit (`gimkit-gemini-helper.user.js`)
* **Multiple Choice & Text Input:** Solves both tile-based multiple-choice and typed-answer flashcard prompts
* **0ms Repeat Cache:** Remembers answered questions during the session for instant recall when Gimkit repeats cards
* **Auto-Flow:** Automatically clicks **Continue** after answering

### 📘 IXL (`ixl-gemini-helper.user.js`)
* **Subjects:** Built primarily for English / Language Arts and text-based prompts
* **Multiple Choice:** Standard single-select tiles (`SelectableTile`) with verified DOM selection checks before submitting
* **Fill-in-the-Blank:** Single and multi-box text/number inputs (`|`-separated)
* **Vertical Drag-and-Drop Ordering:** Sorts `.vertical-order-items-container` lists via YUI3 mouse drag simulation with keyboard fallback and order verification
* **Mistake Memory & Sorry Broadcast HUD:** Logs missed questions locally (`Clear Log`), injects past mistakes into the prompt so they aren't repeated, displays an on-screen explanation banner, and auto-clicks **Got it**
* *Not yet supported:* Dropdown menus, multi-select checkboxes, graphing, or complex equation builders

### 📗 Vocabulary.com (`vocabulary-gemini-helper.user.js`)
* **Multiple Choice:** Definitions, sentence completions, and context questions
* **Image Questions:** "Choose the best picture" (`multiple-image`) questions analyzed via Gemini Vision
* **Spell It / Audio Prompts:** Automatically extracts and submits `Spell the word` challenges
* **Auto-Flow:** Automatically advances through the **Next question** rail

---

## One-Click Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension.
2. Click any install link below (Tampermonkey will open an install tab and auto-update whenever new versions are pushed):
   * **[Install CommonLit Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/commonlit-gemini-helper.user.js)**
   * **[Install Gimkit Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/gimkit-gemini-helper.user.js)**
   * **[Install IXL Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/ixl-gemini-helper.user.js)**
   * **[Install Vocabulary.com Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/vocabulary-gemini-helper.user.js)**

---

## Setup

1. Create a free Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Open an assignment on CommonLit, Gimkit, IXL, or Vocabulary.com.
3. Click the blue **API Key** button on the floating bottom pill and paste your key (stored **locally in Tampermonkey storage** — never sent **anywhere except Google's Gemini API**).
4. Use the **ON / PAUSED** toggle on the pill anytime you want to pause auto-solving.

---

## Roadmap & Feedback

I add new platforms and question formats as they show up in my coursework. If a specific widget gets stuck or misses a submit button:
1. Right-click the element -> **Inspect** and copy the outer HTML of the question container.
2. Open an **[Issue](https://github.com/idk-beep/TamperMonkey-Assignment-Completers/issues)** with the snippet so support can be added!

## License

Released under the [MIT License](LICENSE).

Released under the [MIT License](LICENSE).
