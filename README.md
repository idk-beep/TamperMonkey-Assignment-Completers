# Tampermonkey Study Helpers (Gemini API) 🚧

Work in Progress: This repository is actively growing as I get new assignments across different school platforms. Expect rough edges on unsupported widgets, feedback, bug reports, and pull requests are heavily appreciated!

Open-source Tampermonkey userscripts for **CommonLit, IXL, Vocabulary.com**, and more—all powered by your own **FREE** Google Gemini API key with a shared floating control pill (`ON / PAUSED` + **local** API key storage).

---

## Included Scripts & What Currently Works

### 📖 CommonLit (`commonlit-gemini-helper.user.js`)
* **Reading Comprehension & Guiding Questions:** Reads the active passage and question prompt to select the best multiple-choice answer
* **Short-Answer / Written Responses:** Drafts concise, text-based responses matched to the prompt
* **Auto-Flow:** Handles question progression through assignment sections
* **Auto-Highlight/Annotate:** Automatically highlights and annotates paragraphs.

### 📘 IXL (`ixl-gemini-helper.user.js`)
* **Subjects:** Built primarily for English / Language Arts and text-based prompts (TEMPORARILY)
* **Multiple Choice:** Standard single-select tiles (`SelectableTile`)
* **Fill-in-the-Blank:** Single text input boxes
* **Auto-Flow:** Automatically clicks **Submit** and dismisses **Got it / Next question** feedback cards
* *Not yet supported:* Dropdowns, graphing, or multi-box math problems

### 📗 Vocabulary.com (`vocabulary-gemini-helper.user.js`)
* **Multiple Choice:** Definitions, sentence completions, and context questions
* **Image Questions:** "Choose the best picture" (`multiple-image`) questions analyzed via Gemini Vision
* **Spell It / Audio Prompts:** Automatically fills and submits `Spell the word` challenges
* **Auto-Flow:** Automatically advances through the **Next question** rail

---

## One-Click Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension.
2. Click any install link below (Tampermonkey will open an install tab and auto-update whenever new versions are pushed):
   * **[Install CommonLit Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/commonlit-gemini-helper.user.js)**
   * **[Install IXL Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/ixl-gemini-helper.user.js)**
   * **[Install Vocabulary.com Helper](https://raw.githubusercontent.com/idk-beep/TamperMonkey-Assignment-Completers/main/vocabulary-gemini-helper.user.js)**

---

## Setup

1. Create a free Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Open an assignment on CommonLit, IXL, or Vocabulary.com.
3. Click the blue **API Key** button on the floating bottom pill and paste your key (stored locally in Tampermonkey storage — never sent anywhere except Google's Gemini API).
4. Use the **ON / PAUSED** toggle on the pill anytime you want to pause auto-solving.

---

## Roadmap & Feedback

I add new platforms and question formats as they show up in my coursework. If a specific widget gets stuck or misses a submit button:
1. Right-click the element -> **Inspect** and copy the outer HTML of the question container.
2. Open an **[Issue](https://github.com/idk-beep/TamperMonkey-Assignment-Completers/issues)** with the screenshot of what is seleteced so support can be added!

## License

Released under the [MIT License](LICENSE).
