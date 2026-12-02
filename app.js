(function initCourseApp(root) {
  const SAVE_KEY = 'eng_next_v1';
  const BUILD_VERSION = '20261202-5';
  const BASIC_STORY_BAND = 'L0';
  const SPEECH_RATES = [
    { id: 'slow', label: '慢速', display: '0.7', value: 0.7 },
    { id: 'normal', label: '正常', display: '0.85', value: 0.85 },
    { id: 'fast', label: '快速', display: '1.0', value: 1.0 }
  ];
  const DATA = root.CourseData;
  const ENGINE = root.CourseEngine;
  const LOOKUP = root.CourseLookup;
  const HANDBOOK = root.CourseHandbook;
  const EXAM = root.ExamKnowledge;
  const RULES = root.RulesStory;

  const DEFAULT_PROFILE = {
    name: 'Lin',
    purpose: 'sightseeing',
    stay: 'about ten days',
    lodging: 'the Riverside Hotel',
    city: 'Osaka',
    phoneLast4: '2187',
    hasDriver: true
  };

  let state;
  let lesson = null;
  let mounted = false;
  let toastTimer = null;
  let recognition = null;
  let recognitionRunning = false;
  let recognitionInputId = '';
  let recognitionSubmitFn = null;
  let recognitionRestartTimer = null;
  let recognitionWatchdogTimer = null;
  let recognitionEmptyEnds = 0;
  let micDesired = false;
  let activeUtterance = null;
  let ttsResumeReady = false;
  let currentSpeakText = '';
  let currentSpeakKind = 'narration';
  let lastChapterEnglish = '';
  let lastChapterKind = 'narration';
  let hintShown = false;
  let pendingChapterCheck = null;
  let lessonFailures = 0;
  let lookupSpeech = '';
  let micLogEntries = [];
  let micLogStartedAt = 0;
  let micSessionSeq = 0;

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderLookupTokensOnly(text) {
    if (!LOOKUP) return escapeHtml(text);
    const segments = LOOKUP.segment(text);
    return segments.map((part) => {
      if (part.kind === 'text') return escapeHtml(part.text);
      return `<button class="lookup-token ${part.kind}" type="button" data-lookup-term="${escapeHtml(part.term)}" data-lookup-text="${escapeHtml(part.text)}">${escapeHtml(part.text)}</button>`;
    }).join('');
  }

  function renderLookupWordsOnly(text) {
    const source = String(text || '');
    const pattern = /[A-Za-z]+(?:[’'][A-Za-z]+)*(?:-[A-Za-z0-9]+)?|\d+(?::\d+)?|\d+-\d+/g;
    let output = '';
    let cursor = 0;
    for (const match of source.matchAll(pattern)) {
      output += escapeHtml(source.slice(cursor, match.index));
      const term = LOOKUP.normalize(match[0]);
      output += `<button class="lookup-token word" type="button" data-lookup-term="${escapeHtml(term)}" data-lookup-text="${escapeHtml(match[0])}">${escapeHtml(match[0])}</button>`;
      cursor = match.index + match[0].length;
    }
    output += escapeHtml(source.slice(cursor));
    return output;
  }

  function renderLookupText(text, sentenceZh, kind) {
    if (!LOOKUP) return escapeHtml(text);
    const body = renderLookupTokensOnly(text);
    return `<span class="interactive-english" data-sentence-en="${escapeHtml(text)}" data-sentence-zh="${escapeHtml(sentenceZh || '')}" data-sentence-kind="${escapeHtml(kind || 'narration')}">${body}<button class="sentence-lookup" type="button">整句</button></span>`;
  }

  function defaultState() {
    return {
      version: 1,
      profile: { ...DEFAULT_PROFILE },
      band: 'L1',
      storyVersion: BASIC_STORY_BAND,
      speechRate: 'slow',
      camp: ENGINE.createCampProgress(),
      stories: { airport: null, rules_horror: null },
      chapter: null
    };
  }

  function normalizeStoryState(story) {
    if (!story || typeof story !== 'object') return null;
    return {
      ...story,
      band: BASIC_STORY_BAND,
      revealedRuleIds: Array.isArray(story.revealedRuleIds) ? story.revealedRuleIds : []
    };
  }

  function normalizeLoadedState(parsed) {
    const rateExists = SPEECH_RATES.some((rate) => rate.id === parsed.speechRate);
    return {
      ...defaultState(),
      ...parsed,
      profile: { ...DEFAULT_PROFILE, ...(parsed.profile || {}) },
      storyVersion: BASIC_STORY_BAND,
      speechRate: rateExists ? parsed.speechRate : 'slow',
      camp: {
        ...ENGINE.createCampProgress(),
        ...(parsed.camp || {})
      },
      stories: {
        airport: normalizeStoryState(parsed.stories && parsed.stories.airport),
        rules_horror: normalizeStoryState(parsed.stories && parsed.stories.rules_horror)
      },
      chapter: normalizeStoryState(parsed.chapter)
    };
  }

  function loadState() {
    try {
      const parsed = JSON.parse(root.localStorage.getItem(SAVE_KEY));
      if (!parsed || typeof parsed !== 'object') return defaultState();
      return normalizeLoadedState(parsed);
    } catch (error) {
      return defaultState();
    }
  }

  function saveState() {
    try {
      if (state.chapter) {
        state.chapter.band = BASIC_STORY_BAND;
        state.stories[state.chapter.storyId || 'airport'] = state.chapter;
      }
      state.storyVersion = BASIC_STORY_BAND;
      root.localStorage.setItem(SAVE_KEY, JSON.stringify({
        version: state.version,
        profile: state.profile,
        band: state.band,
        storyVersion: state.storyVersion,
        speechRate: state.speechRate,
        camp: state.camp,
        stories: state.stories,
        chapter: state.chapter
      }));
      $('saveBadge').textContent = '已存本机';
      $('saveNotice').textContent = '最近保存：' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    } catch (error) {
      $('saveBadge').textContent = '保存失败';
      $('saveNotice').textContent = '本机存储不可用。完成记录只能保留在当前页面。';
    }
  }

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function currentMicEnvironment() {
    return {
      page: root.location.href,
      secureContext: Boolean(root.isSecureContext),
      userAgent: root.navigator.userAgent || '',
      language: root.navigator.language || '',
      visibility: document.visibilityState || '',
      buildVersion: BUILD_VERSION,
      speechRecognition: Boolean(root.SpeechRecognition || root.webkitSpeechRecognition),
      mediaDevices: Boolean(root.navigator.mediaDevices && root.navigator.mediaDevices.getUserMedia)
    };
  }

  function syncBuildVersion() {
    $('buildVersion').textContent = `v${BUILD_VERSION}`;
    try {
      const url = new URL(root.location.href);
      if (url.protocol.startsWith('http') && url.searchParams.get('v') !== BUILD_VERSION) {
        url.searchParams.set('v', BUILD_VERSION);
        root.history.replaceState(null, '', url.toString());
      }
    } catch (error) {}
  }

  function getMicLog() {
    return {
      generatedAt: new Date().toISOString(),
      environment: currentMicEnvironment(),
      events: [...micLogEntries]
    };
  }

  function formatMicLog() {
    return JSON.stringify(getMicLog(), null, 2);
  }

  function renderMicLog() {
    const output = $('micLogOutput');
    if (output) output.textContent = formatMicLog();
  }

  function logMic(event, details) {
    if (!micLogStartedAt) micLogStartedAt = Date.now();
    const entry = {
      at: new Date().toISOString(),
      elapsedMs: Date.now() - micLogStartedAt,
      event,
      ...(details && typeof details === 'object' ? details : { detail: details })
    };
    micLogEntries.push(entry);
    if (micLogEntries.length > 300) micLogEntries = micLogEntries.slice(-300);
    renderMicLog();
  }

  function openMicLog() {
    renderMicLog();
    logMic('log:open');
    $('micLogPanel').hidden = false;
  }

  async function probeMicrophone() {
    logMic('probe:start');
    logMic('probe:environment', currentMicEnvironment());
    try {
      if (root.navigator.permissions && root.navigator.permissions.query) {
        try {
          const permission = await root.navigator.permissions.query({ name: 'microphone' });
          logMic('probe:permission', { state: permission.state });
        } catch (error) {
          logMic('probe:permission-error', { name: error.name, message: error.message });
        }
      }
      if (!root.navigator.mediaDevices || !root.navigator.mediaDevices.getUserMedia) {
        logMic('probe:error', { name: 'NotSupported', message: 'getUserMedia unavailable' });
        return;
      }
      const stream = await root.navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const tracks = stream.getTracks().map((track) => ({
        kind: track.kind,
        label: track.label,
        readyState: track.readyState,
        settings: typeof track.getSettings === 'function' ? track.getSettings() : {}
      }));
      stream.getTracks().forEach((track) => track.stop());
      logMic('probe:success', {
        tracks: tracks.map((track, index) => ({
          ...track,
          readyStateAfterStop: stream.getTracks()[index].readyState
        }))
      });
    } catch (error) {
      logMic('probe:error', { name: error.name || 'Error', message: error.message || String(error) });
    }
  }

  async function copyMicLog() {
    const text = formatMicLog();
    try {
      if (root.navigator.clipboard && root.navigator.clipboard.writeText) {
        await root.navigator.clipboard.writeText(text);
        toast('麦克风日志已复制。');
        logMic('log:copied');
        return;
      }
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      toast('麦克风日志已复制。');
      logMic('log:copied');
    } catch (error) {
      logMic('log:copy-error', { name: error.name, message: error.message });
      toast('复制失败，请长按日志手动复制。');
    }
  }

  function showScreen(id) {
    if (id !== 'screenLesson' && id !== 'screenChapter') stopMic();
    document.querySelectorAll('.screen').forEach((screen) => {
      screen.hidden = screen.id !== id;
    });
    root.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function hydrateProfile() {
    $('profileName').value = state.profile.name || '';
    $('profilePurpose').value = state.profile.purpose || 'sightseeing';
    $('profileStay').value = state.profile.stay || '';
    $('profileLodging').value = state.profile.lodging || '';
    $('profileCity').value = state.profile.city || '';
    $('bandSelect').value = state.band || 'L1';
    renderSpeechRateControl();
  }

  function currentSpeechRate() {
    return SPEECH_RATES.find((rate) => rate.id === state.speechRate) || SPEECH_RATES[0];
  }

  function renderSpeechRateControl() {
    const rate = currentSpeechRate();
    $('btnSpeechRate').textContent = `语速：${rate.label} ${rate.display}×`;
  }

  function cycleSpeechRate() {
    const currentIndex = SPEECH_RATES.findIndex((rate) => rate.id === state.speechRate);
    const next = SPEECH_RATES[(currentIndex + 1) % SPEECH_RATES.length];
    state.speechRate = next.id;
    renderSpeechRateControl();
    saveState();
    toast(`英文播放语速：${next.label} ${next.display}×`);
  }

  function readProfile() {
    state.profile = {
      ...state.profile,
      name: $('profileName').value.trim() || DEFAULT_PROFILE.name,
      purpose: $('profilePurpose').value,
      stay: $('profileStay').value.trim() || DEFAULT_PROFILE.stay,
      lodging: $('profileLodging').value.trim() || DEFAULT_PROFILE.lodging,
      city: $('profileCity').value.trim() || DEFAULT_PROFILE.city
    };
    state.band = $('bandSelect').value;
    saveState();
    renderHomeStats();
  }

  function renderHomeStats() {
    const completed = (state.camp && state.camp.completed ? state.camp.completed.length : 0);
    const skipped = (state.camp && state.camp.skipped ? state.camp.skipped.length : 0);
    const chapterStatus = state.chapter
      ? state.chapter.storyId === 'rules_horror'
        ? state.chapter.endingId ? '规则怪谈已结束' : '规则怪谈中'
        : state.chapter.endingId ? '已到结局' : '进行中'
      : '未开始';
    $('homeStats').innerHTML = `
      <div class="stat"><b>${completed}/15</b><span>基础营完成</span></div>
      <div class="stat"><b>${skipped}</b><span>已跳过</span></div>
      <div class="stat"><b>${escapeHtml(state.band)}</b><span>基础营等级</span></div>
      <div class="stat"><b>${chapterStatus}</b><span>剧本进度</span></div>
    `;
  }

  function renderHome() {
    hydrateProfile();
    renderHomeStats();
    $('btnContinueChapter').hidden = !state.stories.airport;
    $('btnContinueRules').hidden = !state.stories.rules_horror;
    showScreen('screenHome');
  }

  function renderCamp() {
    const bands = [
      { id: 'L0', label: 'L0 · 能参与' },
      { id: 'L1', label: 'L1 · 能办成事' },
      { id: 'L2', label: 'L2 · 能处理小问题' }
    ];
    const html = bands.map((band) => {
      const nodes = DATA.baseCamp.nodes.filter((node) => node.band === band.id);
      const trial = DATA.baseCamp.trials.find((item) => item.band === band.id);
      return `
        <section class="band-section">
          <div class="band-head"><h2>${band.label}</h2><span>${nodes.length} 个微关卡 + 1 个阶段试炼</span></div>
          <div class="course-grid">
            ${nodes.map((node) => {
              const done = state.camp.completed.includes(node.id);
              const skipped = state.camp.skipped.includes(node.id);
              return `
                <button class="course-card ${done ? 'done' : ''} ${skipped ? 'skipped' : ''}" data-camp-id="${node.id}" type="button">
                  <span class="state-dot"></span>
                  <span class="tag">${escapeHtml(DATA.baseCamp.zones.find((zone) => zone.id === node.zoneId).title)}</span>
                  <h3>${escapeHtml(node.title)}</h3>
                  <p>${escapeHtml(node.ability)}</p>
                </button>`;
            }).join('')}
          </div>
          <div class="trial-row">
            <button class="trial-card" data-trial-id="${trial.id}" type="button">
              <strong>${escapeHtml(trial.title)}</strong>
              <p>${escapeHtml(trial.ability)}</p>
            </button>
          </div>
        </section>`;
    }).join('');
    $('campMap').innerHTML = html;
    $('campMap').querySelectorAll('[data-camp-id]').forEach((button) => {
      button.addEventListener('click', () => startCampItem(button.dataset.campId));
    });
    $('campMap').querySelectorAll('[data-trial-id]').forEach((button) => {
      button.addEventListener('click', () => startCampItem(button.dataset.trialId, true));
    });
    showScreen('screenCamp');
  }

  function renderHandbook(query) {
    const needle = String(query || '').trim().toLowerCase();
    const sample = HANDBOOK.curriculumSample;
    const sections = HANDBOOK.sections.filter((section) => {
      if (!needle) return true;
      return [section.title, section.summary, section.body, ...(section.examples || [])]
        .join(' ')
        .toLowerCase()
        .includes(needle);
    });
    $('handbookGrid').innerHTML = sections.length ? sections.map((section) => `
      <article class="handbook-card" data-handbook-id="${escapeHtml(section.id)}">
        <span class="pill">${escapeHtml(section.level)}</span>
        <h2>${escapeHtml(section.title)}</h2>
        <p><strong>${escapeHtml(section.summary)}</strong></p>
        <p>${escapeHtml(section.body)}</p>
        ${(section.examples || []).map((example) => `<p class="handbook-example">${escapeHtml(example)}</p>`).join('')}
      </article>`).join('') : '<div class="notice">没有找到对应知识，可以换一个更短的关键词。</div>';
    $('handbookSources').innerHTML = `
      <h2>来源与当前边界</h2>
      <p class="muted">当前手册是基础营原型的知识索引，不等同于已经完整导入某一学段教材。后续会按官方课程标准建立完整清单。</p>
      <ul>${HANDBOOK.sources.map((source) => `<li>${escapeHtml(source)}</li>`).join('')}</ul>
      <h2>考试主路线</h2>
      <div class="exam-track-grid">
        ${Object.values(EXAM.tracks).map((track) => `
          <article class="handbook-card exam-track">
            <span class="pill">${escapeHtml(track.title)}</span>
            <h3>${escapeHtml(track.role)}</h3>
            <p>${escapeHtml(track.sourcePolicy)}</p>
            <p><strong>首批能力节点：</strong>${track.nodes.length} 个</p>
            <ul>${track.nodes.slice(0, 5).map((node) => `<li><strong>${escapeHtml(node.title)}</strong>：${escapeHtml(node.canDo)}</li>`).join('')}</ul>
          </article>`).join('')}
      </div>
      <h3>已核验版本</h3>
      <ul>${EXAM.sources.map((source) => `<li><strong>${escapeHtml(source.title)}</strong> · ${escapeHtml(source.publisher || '')} · ${escapeHtml(source.published || source.publishedYear || '')} ${source.isbn ? '· ISBN ' + escapeHtml(source.isbn) : ''}</li>`).join('')}</ul>`;
    $('curriculumSample').innerHTML = `
      <p class="eyebrow">${escapeHtml(sample.label)}</p>
      <h2>${escapeHtml(sample.title)}</h2>
      <p><span class="pill">${escapeHtml(sample.stage)}</span></p>
      <p><strong>来源：</strong>${escapeHtml(sample.sourceTitle)}</p>
      <p class="muted">${escapeHtml(sample.verification)}</p>
      <div class="handbook-grid">
        <div>
          <h3>本段学习目标</h3>
          <ul>${sample.objectives.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
        </div>
        <div>
          <h3>基础例句</h3>
          ${sample.examples.map((example) => `<p class="handbook-example">${escapeHtml(example)}</p>`).join('')}
        </div>
      </div>
      <p class="source-note">官方通知：<a href="${escapeHtml(sample.sourcePage)}" target="_blank" rel="noreferrer">教育部页面</a> · 英语课标附件：<a href="${escapeHtml(sample.sourcePdf)}" target="_blank" rel="noreferrer">PDF 链接</a></p>
      <p class="source-note">${escapeHtml(sample.nextCheck)}</p>`;
    showScreen('screenHandbook');
  }

  function startCampItem(id, isTrial) {
    const item = isTrial
      ? DATA.baseCamp.trials.find((entry) => entry.id === id)
      : DATA.baseCamp.nodes.find((entry) => entry.id === id);
    if (!item) return;
    lesson = {
      item,
      index: 0,
      resolved: false,
      support: 'independent',
      isTrial: Boolean(isTrial)
    };
    hintShown = false;
    lessonFailures = 0;
    showScreen('screenLesson');
    renderLessonStep();
  }

  function speakerLine(name, english, chinese, kind) {
    return `
      <div class="speaker-line">
        <div class="speaker-avatar">${escapeHtml((name || 'A').slice(0, 1))}</div>
        <div>
          <p class="speaker-name">${escapeHtml(name || 'NPC')}</p>
          <p class="english-line">${renderLookupText(english, chinese, kind || currentSpeakKind)}</p>
          <p class="line-zh" hidden>${escapeHtml(chinese || '')}</p>
        </div>
      </div>`;
  }

  function lessonSpeakerLine(name, english, chinese) {
    return speakerLine(name, english, chinese, currentSpeakKind);
  }

  function renderLessonStep() {
    if (!lesson) return;
    pauseRecognition();
    const step = lesson.item.steps[lesson.index];
    if (!step) return finishCampItem();
    hintShown = false;
    lessonFailures = 0;
    currentSpeakText = '';
    currentSpeakKind = lesson.item.zoneId === 'talk' ? 'info' : 'officer';
    $('lessonEyebrow').textContent = `${lesson.item.band} · ${lesson.item.zoneId.toUpperCase()}`;
    $('lessonTitle').textContent = lesson.item.title;
    $('lessonGoal').textContent = lesson.item.ability;
    $('lessonProgress').style.width = `${Math.round((lesson.index / lesson.item.steps.length) * 100)}%`;
    $('lessonProgress').textContent = `${lesson.index + 1} / ${lesson.item.steps.length}`;
    $('feedback').textContent = '';
    $('feedback').className = 'feedback';
    $('hintBox').hidden = true;
    $('hintBox').textContent = '';
    $('lessonChoices').innerHTML = '';
    $('answerBox').hidden = true;
    $('btnContinue').hidden = true;
    $('lessonBody').innerHTML = '';

    if (step.kind === 'explain') {
      $('lessonBody').innerHTML = `
        <p class="eyebrow">FOUNDATION</p>
        <h2>${escapeHtml(step.title)}</h2>
        <p>${escapeHtml(step.body)}</p>
        <div class="explain-table">
          ${(step.rows || []).map((row) => `
            <div class="explain-row">
              <b>${escapeHtml(row.label)}</b>
              <span>${escapeHtml(row.form)}</span>
              <span>${escapeHtml(row.example)}</span>
            </div>`).join('')}
        </div>
        <p class="muted">${escapeHtml(step.note || '')}</p>`;
      $('btnSpeak').hidden = true;
      $('btnContinue').hidden = false;
      lesson.resolved = true;
      return;
    }

    if (step.kind === 'choice' || step.kind === 'apply') {
      $('btnSpeak').hidden = true;
      const label = step.kind === 'apply' ? 'TRANSFER · APPLY IT AGAIN' : 'CHOOSE';
      $('lessonBody').innerHTML = `<p class="eyebrow">${label}</p><h2>${renderLookupText(step.prompt, step.promptZh, 'narration')}</h2><p class="muted">${escapeHtml(step.promptZh || '')}</p>`;
      ENGINE.shuffleOptions(step.options, `${lesson.item.id}-${lesson.index}`).forEach((option, index) => {
        const row = document.createElement('div');
        row.className = 'choice-option';
        row.dataset.optionLabel = option.label;
        const button = document.createElement('button');
        button.className = 'choice-btn';
        button.type = 'button';
        button.textContent = option.label;
        button.addEventListener('click', () => {
          if (option.ok) {
            $('feedback').className = 'feedback good';
            $('feedback').textContent = '判断正确。';
            $('btnContinue').hidden = false;
            lesson.resolved = true;
          } else {
            $('feedback').className = 'feedback warn';
            const meaning = LOOKUP && LOOKUP.translateSentence(option.label);
            $('feedback').textContent = (meaning ? `这句意思是：“${meaning}”。 ` : '') + '再看一下题目中的交际目标，然后重选。';
          }
        });
        const help = document.createElement('button');
        help.className = 'option-help';
        help.type = 'button';
        help.textContent = '看意思';
        help.addEventListener('click', () => openOptionHelp(option));
        row.append(button, help);
        $('lessonChoices').appendChild(row);
      });
      return;
    }

    if (step.kind === 'speak') {
      $('btnSpeak').hidden = false;
      currentSpeakText = step.prompt;
      $('lessonBody').innerHTML = lessonSpeakerLine(step.npc, step.prompt, step.sentenceZh || step.promptZh);
      $('answerBox').hidden = false;
      $('answerInput').value = '';
      resumeRecognitionIfDesired();
      return;
    }

    if (step.kind === 'confirm') {
      $('btnSpeak').hidden = false;
      currentSpeakText = step.prompt;
      currentSpeakKind = 'officer';
      $('lessonBody').innerHTML = `
        <p class="eyebrow">QUICK CHECK</p>
        <h2>${renderLookupText(step.prompt, step.promptZh, currentSpeakKind)}</h2>
        <p class="muted">${escapeHtml(step.promptZh || '')}</p>`;
      $('answerBox').hidden = false;
      $('answerInput').value = '';
      $('hintBox').textContent = step.hint || '先不看答案，补全或替换一个关键词。';
      resumeRecognitionIfDesired();
    }
  }

  function evaluateCampAnswer(step, text) {
    if (step.kind === 'confirm') {
      const normalized = ENGINE.normalizeText(text);
      const ok = step.answers.some((answer) => normalized === ENGINE.normalizeText(answer));
      return { ok, intentOK: ok, formOK: ok, missingFacts: ok ? 0 : 1, evidence: ok ? 'independent' : 'none' };
    }
    return ENGINE.evaluateRule(step.rule, text);
  }

  function submitCampAnswer() {
    if (!lesson) return;
    const step = lesson.item.steps[lesson.index];
    const answer = $('answerInput').value;
    if (!answer.trim()) {
      $('feedback').className = 'feedback warn';
      $('feedback').textContent = '先输入一句或点“开始说”。';
      renderLessonHint(step);
      return;
    }
    const result = evaluateCampAnswer(step, answer);
    if (!result.ok) {
      lessonFailures += 1;
      const missing = result.missingFacts ? `还缺少 ${result.missingFacts} 项信息。` : '';
      $('feedback').className = 'feedback warn';
      $('feedback').textContent = result.intentOK ? `${missing}再补完整一点。` : '我还没听懂这个交际意图，再试一次。';
      if (lessonFailures >= 1) renderLessonHint(step);
      return;
    }
    const support = hintShown ? 'frame' : result.evidence === 'needs_confirmation' ? 'correction' : 'independent';
    lesson.support = support;
    $('feedback').className = 'feedback good';
    $('feedback').textContent = result.formOK ? '说得清楚，可以继续。' : '意思到了。继续后会用更自然的目标形式再确认一次。';
    lesson.resolved = true;
    $('btnContinue').hidden = false;
    $('btnSubmitAnswer').disabled = true;
    pauseRecognition();
  }

  function continueLesson() {
    if (!lesson || !lesson.resolved) return;
    lesson.resolved = false;
    lesson.index += 1;
    $('btnSubmitAnswer').disabled = false;
    if (lesson.index >= lesson.item.steps.length) finishCampItem();
    else renderLessonStep();
  }

  function renderLessonHint(step) {
    hintShown = true;
    document.querySelectorAll('#lessonBody .line-zh').forEach((line) => { line.hidden = false; });
    const scaffold = step.scaffold;
    $('hintBox').hidden = false;
    if (!scaffold) {
      $('hintBox').textContent = step.hint || step.promptZh || '先抓住任务中的一个关键词。';
      return;
    }
    $('hintBox').innerHTML = `
      <p>${escapeHtml(step.promptZh || '先照着句型说，再替换成你的信息。')}</p>
      ${scaffold.note ? `<p>${escapeHtml(scaffold.note)}</p>` : ''}
      <p><strong>句型：</strong>${renderLookupText(scaffold.template, '', currentSpeakKind)}</p>
      <p><strong>示例：</strong>${renderLookupText(scaffold.example, scaffold.exampleZh || '', currentSpeakKind)}</p>
      <div class="answer-actions">
        <button class="secondary-btn" id="btnFillTemplate" type="button">填入句型</button>
        <button class="ghost-btn" id="btnSpeakExample" type="button">听示例</button>
      </div>`;
    $('btnFillTemplate').addEventListener('click', () => {
      $('answerInput').value = scaffold.fill;
      $('answerInput').focus();
    });
    $('btnSpeakExample').addEventListener('click', () => {
      speakText(scaffold.example, currentSpeakKind, lesson.item.band);
    });
  }

  function finishCampItem() {
    state.camp = ENGINE.completeCampNode(state.camp, lesson.item.id, { support: lesson.support });
    saveState();
    toast('已完成，但不会自动标记为掌握。');
    lesson = null;
    renderCamp();
  }

  function skipCurrentCampItem() {
    if (!lesson) return;
    state.camp = ENGINE.skipCampNode(state.camp, lesson.item.id);
    saveState();
    toast('已跳过。后续遇到相关问题时仍会插入补课。');
    lesson = null;
    renderCamp();
  }

  function renderChapterStart() {
    $('btnContinueChapter').hidden = !state.stories.airport;
    showScreen('screenChapterStart');
  }

  function renderRulesStart() {
    $('btnContinueRules').hidden = !state.stories.rules_horror;
    showScreen('screenRulesStart');
  }

  function startChapterNew() {
    readProfile();
    state.storyVersion = BASIC_STORY_BAND;
    state.chapter = ENGINE.createChapterState({
      ...state.profile,
      lodging_name: state.profile.lodging,
      lodging_area: state.profile.city
    }, BASIC_STORY_BAND);
    state.chapter.storyId = 'airport';
    saveState();
    lastChapterEnglish = '';
    lastChapterKind = 'narration';
    showScreen('screenChapter');
    renderChapterItem();
  }

  function continueChapter() {
    if (!state.stories.airport) return;
    state.chapter = state.stories.airport;
    state.chapter.band = BASIC_STORY_BAND;
    state.storyVersion = BASIC_STORY_BAND;
    showScreen('screenChapter');
    renderChapterItem();
  }

  function startRulesStory() {
    readProfile();
    state.storyVersion = BASIC_STORY_BAND;
    state.chapter = ENGINE.createChapterState(state.profile, BASIC_STORY_BAND);
    state.chapter.storyId = 'rules_horror';
    state.chapter.sceneId = 'RH-S1';
    state.chapter.taskId = 'RH-T1';
    state.chapter.rules_outcome = null;
    state.chapter.unsafe_rule_action = false;
    state.chapter.revealedRuleIds = [];
    saveState();
    lastChapterEnglish = '';
    lastChapterKind = 'narration';
    showScreen('screenChapter');
    renderChapterItem();
  }

  function continueRulesStory() {
    if (!state.stories.rules_horror) return;
    state.chapter = state.stories.rules_horror;
    state.chapter.band = BASIC_STORY_BAND;
    state.storyVersion = BASIC_STORY_BAND;
    showScreen('screenChapter');
    renderChapterItem();
  }

  function activeStory() {
    return state.chapter && state.chapter.storyId === 'rules_horror'
      ? RULES.rulesStory
      : DATA.chapterOne;
  }

  function sceneById(id) {
    return activeStory().scenes.find((scene) => scene.id === id);
  }

  function currentScene() {
    return state.chapter ? sceneById(state.chapter.sceneId) : null;
  }

  function taskById(id) {
    return activeStory().tasks.find((task) => task.id === id);
  }

  function renderTaskRail(scene) {
    const current = taskById(scene.taskId);
    $('chapterTasks').innerHTML = activeStory().tasks.map((task) => {
      const done = current && task.order < current.order;
      const active = current && task.id === current.id;
      return `<div class="task-chip ${done ? 'done' : ''} ${active ? 'active' : ''}">${task.order}. ${task.title}</div>`;
    }).join('');
  }

  function displayProfileText(text) {
    return ENGINE.formatText(text, state.chapter ? state.chapter.profile : state.profile);
  }

  function chapterItemVisible(item) {
    return !item.branch || item.branch === state.chapter.pickup_choice;
  }

  function chapterHistoryHtml(scene, endExclusive) {
    const lines = [];
    for (let index = 0; index < Math.min(endExclusive, scene.items.length); index++) {
      const item = scene.items[index];
      if (!chapterItemVisible(item)) continue;
      if (item.type === 'npc') {
        const text = item.text ? (item.text[state.chapter.band] || item.text.L1) : '';
        lines.push(`<div class="conversation-line">${speakerLine(
          item.speaker,
          displayProfileText(text),
          item.textZh || '',
          item.voice || 'narration'
        )}</div>`);
      } else if (item.type === 'narration') {
        const text = item.text ? (item.text[state.chapter.band] || item.text.L1) : '';
        lines.push(`
          <div class="conversation-line">
            <p class="eyebrow">SCENE</p>
            <p class="english-line">${renderLookupText(displayProfileText(text), item.textZh || '', 'narration')}</p>
            <p class="line-zh" hidden>${escapeHtml(item.textZh || '')}</p>
          </div>`);
      }
    }
    return lines.length ? `<div class="conversation-history">${lines.join('')}</div>` : '';
  }

  function renderChapterRules(scene) {
    const rules = scene.rules || [];
    const visibleItemIds = new Set();
    for (let index = 0; index <= state.chapter.itemIndex && index < scene.items.length; index++) {
      const item = scene.items[index];
      if (chapterItemVisible(item)) visibleItemIds.add(item.id);
    }
    const revealed = new Set(Array.isArray(state.chapter.revealedRuleIds) ? state.chapter.revealedRuleIds : []);
    let changed = false;
    rules.forEach((rule) => {
      if (rule.revealItemId && visibleItemIds.has(rule.revealItemId) && !revealed.has(rule.id)) {
        revealed.add(rule.id);
        changed = true;
      }
    });
    if (changed) {
      state.chapter.revealedRuleIds = [...revealed];
      saveState();
    }
    const visibleRules = rules.filter((rule) => revealed.has(rule.id));
    $('chapterRulePanel').hidden = visibleRules.length === 0;
    $('chapterRuleList').innerHTML = visibleRules.map((rule) => `
      <article class="chapter-rule">
        <p class="english-line">${renderLookupText(rule.en, rule.zh, 'narration')}</p>
        <p class="chapter-rule-zh">${escapeHtml(rule.zh)}</p>
      </article>`).join('');
  }

  function chapterHintData(item) {
    if (item.scaffold) {
      return {
        template: item.scaffold.template || '',
        example: item.scaffold.example || '',
        exampleZh: item.scaffold.exampleZh || item.promptZh || ''
      };
    }
    if (!item.check || !item.check.prompt) return { template: '', example: '', exampleZh: '' };
    const answer = item.check.answers && item.check.answers.length
      ? item.check.answers[0]
      : item.check.answersByState && state.chapter.bag_status
        ? (item.check.answersByState[state.chapter.bag_status] || [])[0]
        : '';
    return {
      template: item.check.prompt,
      example: answer ? item.check.prompt.replace(/_{2,}/, answer) : '',
      exampleZh: item.promptZh || ''
    };
  }

  function showChapterHint(item) {
    hintShown = true;
    document.querySelectorAll('#chapterBody .line-zh').forEach((line) => { line.hidden = false; });
    const hint = chapterHintData(item);
    $('chapterHintBox').hidden = false;
    $('chapterHintBox').innerHTML = `
      <p>${escapeHtml(item.hint || item.promptZh || '先用短句完成当前交际目标。')}</p>
      ${hint.template ? `<p><strong>句型：</strong>${renderLookupText(hint.template, '', currentSpeakKind)}</p>` : ''}
      ${hint.example ? `<p><strong>示例：</strong>${renderLookupText(hint.example, hint.exampleZh, currentSpeakKind)}</p>` : ''}
      ${hint.template || hint.example ? `
        <div class="answer-actions">
          <button class="secondary-btn" id="btnUseChapterHint" type="button">填入示例</button>
          <button class="ghost-btn" id="btnSpeakChapterExample" type="button">听示例</button>
        </div>` : ''}`;
    if ($('btnUseChapterHint')) {
      $('btnUseChapterHint').addEventListener('click', () => {
        $('chapterAnswer').value = hint.template || hint.example;
        $('chapterAnswer').focus();
      });
    }
    if ($('btnSpeakChapterExample')) {
      $('btnSpeakChapterExample').addEventListener('click', () => {
        speakText(hint.example || hint.template, currentSpeakKind, state.chapter.band);
      });
    }
  }

  function renderChapterItem() {
    const scene = currentScene();
    if (!scene) return renderEnding(ENGINE.resolveEnding(state.chapter));
    pauseRecognition();
    $('chapterTask').textContent = `${scene.taskId} · ${taskById(scene.taskId).title}`;
    $('chapterScene').textContent = scene.title;
    $('chapterImage').hidden = !scene.image;
    if (scene.image) $('chapterImage').src = scene.image;
    $('chapterImage').alt = scene.title;
    renderTaskRail(scene);
    $('chapterChoices').innerHTML = '';
    $('chapterAnswerBox').hidden = true;
    $('chapterCheckBox').hidden = true;
    $('chapterCheckInput').value = '';
    pendingChapterCheck = null;
    $('chapterHintBox').hidden = true;
    $('chapterHintBox').textContent = '';
    $('chapterFeedback').textContent = '';
    $('chapterFeedback').className = 'feedback';
    $('btnChapterContinue').hidden = true;
    $('btnChapterSpeak').hidden = false;
    $('btnSubmitChapterAnswer').disabled = false;
    hintShown = false;
    currentSpeakText = '';
    currentSpeakKind = 'narration';

    let item = scene.items[state.chapter.itemIndex];
    while (item && item.branch && item.branch !== state.chapter.pickup_choice) {
      state.chapter.itemIndex += 1;
      item = scene.items[state.chapter.itemIndex];
    }
    if (!item) return finishChapterScene(scene);
    renderChapterRules(scene);
    if (item.type === 'narration' || item.type === 'npc') {
      const text = item.text ? (item.text[state.chapter.band] || item.text.L1) : '';
      const english = displayProfileText(text);
      currentSpeakText = english;
      currentSpeakKind = item.voice || 'narration';
      lastChapterEnglish = english;
      lastChapterKind = currentSpeakKind;
      $('chapterBody').innerHTML = chapterHistoryHtml(scene, state.chapter.itemIndex + 1);
      $('btnChapterContinue').hidden = false;
      return;
    }

    if (item.type === 'speak') {
      const prompt = displayProfileText(item.prompt);
      currentSpeakText = lastChapterEnglish;
      currentSpeakKind = lastChapterKind;
      $('chapterBody').innerHTML = `${chapterHistoryHtml(scene, state.chapter.itemIndex)}
        <section class="chapter-turn">
          <p class="eyebrow">YOUR TURN</p>
          <h2>${renderLookupText(prompt, item.promptZh, 'officer')}</h2>
          <p class="muted">Answer in English. Use “Hint” if you need Chinese support.</p>
        </section>`;
      $('chapterAnswerBox').hidden = false;
      $('chapterAnswer').value = '';
      setMicTarget('chapterAnswer', submitChapterAnswer);
      return;
    }

    if (item.type === 'choice') {
      $('chapterBody').innerHTML = `${chapterHistoryHtml(scene, state.chapter.itemIndex)}
        <section class="chapter-turn">
          <p class="eyebrow">CHOICE</p>
          <h2>${escapeHtml(item.prompt)}</h2>
          <p class="muted">${escapeHtml(item.promptZh || '')}</p>
        </section>`;
      $('btnChapterSpeak').hidden = true;
      item.options.forEach((option) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'choice-btn';
        button.textContent = option.label;
        button.addEventListener('click', () => chooseChapterOption(item, option));
        $('chapterChoices').appendChild(button);
      });
    }
  }

  function chooseChapterOption(item, option) {
    state.chapter = ENGINE.applyChoice(state.chapter, option);
    if (option.feedback) toast(option.feedback);
    if (!option.next) state.chapter.itemIndex += 1;
    saveState();
    if (state.chapter.sceneId.startsWith('CH1-E') || state.chapter.sceneId.startsWith('RH-E')) {
      renderEnding(state.chapter.sceneId.slice(-2) === 'E3' ? 'bad' : ENGINE.resolveEnding(state.chapter));
    } else {
      renderChapterItem();
    }
  }

  function chapterContinue() {
    const scene = currentScene();
    state.chapter.itemIndex += 1;
    saveState();
    if (state.chapter.itemIndex >= scene.items.length) finishChapterScene(scene);
    else renderChapterItem();
  }

  function finishChapterScene(scene) {
    if (scene.endingId) {
      state.chapter.endingId = scene.endingId;
      saveState();
      return renderEnding(scene.endingId);
    }
    if (scene.next === 'AUTO_ENDING') {
      const ending = resolveStoryEnding();
      return renderEnding(ending || 'bad');
    }
    if (scene.next) {
      state.chapter.sceneId = scene.next;
      state.chapter.itemIndex = 0;
      saveState();
      return renderChapterItem();
    }
    renderEnding(resolveStoryEnding());
  }

  function resolveStoryEnding() {
    if (state.chapter && state.chapter.storyId === 'rules_horror') {
      if (state.chapter.unsafe_rule_action) return 'bad';
      if (state.chapter.rules_outcome === 'safe') return 'safe';
      return 'normal';
    }
    return ENGINE.resolveEnding(state.chapter);
  }

  function applySuccessFlags(itemId) {
    const chapter = state.chapter;
    if (itemId === 'T6-02') chapter.driver_confirmed = true;
    if (itemId === 'T6-03A') chapter.vehicle_confirmed = true;
    if (itemId === 'T6-06') chapter.destination_confirmed = true;
    if (itemId === 'T6-08') chapter.bag_told_to_driver = true;
  }

  function submitChapterAnswer() {
    const scene = currentScene();
    const item = scene.items[state.chapter.itemIndex];
    const answer = $('chapterAnswer').value;
    if (!answer.trim()) {
      $('chapterFeedback').className = 'feedback warn';
      $('chapterFeedback').textContent = '先输入一句或点“开始说”。';
      showChapterHint(item);
      return;
    }
    const result = ENGINE.evaluateRule(item.rule, answer);
    logMic('answer:submit', {
      source: 'chapter',
      itemId: item.id,
      text: answer.trim(),
      ok: result.ok,
      intentOK: result.intentOK,
      blocked: result.blocked,
      formOK: result.formOK,
      missingFacts: result.missingFacts
    });
    if (!result.ok) {
      $('chapterFeedback').className = 'feedback warn';
      $('chapterFeedback').textContent = result.intentOK
        ? `交际意图是对的，但还缺少 ${result.missingFacts || 1} 项信息。`
        : '这个回答还没有完成当前交际目标。可以在提示后重说。';
      showChapterHint(item);
      return;
    }
    state.chapter = ENGINE.addChapterEvidence(state.chapter, item.abilityId, result);
    applySuccessFlags(item.id);
    saveState();
    const standardAnswer = chapterHintData(item).example;
    const recognitionNote = item.rule.recognitionNote && item.rule.recognitionNote.pattern.test(ENGINE.normalizeText(answer))
      ? item.rule.recognitionNote.text
      : '';
    $('chapterFeedback').className = result.formOK ? 'feedback good' : 'feedback warn';
    $('chapterFeedback').textContent = result.formOK
      ? [
          recognitionNote,
          '意思和基本表达通过，可以继续。',
          standardAnswer ? `标准说法：${standardAnswer}` : ''
        ].filter(Boolean).join(' ')
      : [
          recognitionNote,
          '已识别你的交际意图，但语序或目标形式有错误；修正后才能真正通过。',
          standardAnswer ? `标准说法：${standardAnswer}` : ''
        ].filter(Boolean).join(' ');
    $('btnSubmitChapterAnswer').disabled = true;
    pauseRecognition();
    if (item.check) {
      pendingChapterCheck = item.check;
      $('chapterCheckPrompt').textContent = item.check.prompt;
      $('chapterCheckInput').value = '';
      $('chapterCheckBox').hidden = false;
      $('btnChapterContinue').hidden = true;
      setMicTarget('chapterCheckInput', submitChapterCheck);
    } else {
      $('btnChapterContinue').hidden = false;
    }
  }

  function submitChapterCheck() {
    if (!pendingChapterCheck) return;
    const answer = ENGINE.normalizeText($('chapterCheckInput').value);
    const acceptedAnswers = pendingChapterCheck.answersByState
      ? pendingChapterCheck.answersByState[state.chapter.bag_status] || []
      : pendingChapterCheck.answers || [];
    const accepted = acceptedAnswers.some((entry) => ENGINE.normalizeText(entry) === answer);
    if (!accepted) {
      $('chapterFeedback').className = 'feedback warn';
      $('chapterFeedback').textContent = '关键词还没对，再看一眼当前句子的缺口。';
      return;
    }
    $('chapterFeedback').className = 'feedback good';
    $('chapterFeedback').textContent = '修正完成，任务通过。可以继续。';
    $('chapterCheckBox').hidden = true;
    $('btnChapterContinue').hidden = false;
    pendingChapterCheck = null;
    pauseRecognition();
    recognitionInputId = 'chapterAnswer';
    recognitionSubmitFn = submitChapterAnswer;
    updateMicUi();
  }

  function renderEnding(endingId) {
    const story = activeStory();
    const safeEnding = story.endings.find((ending) => ending.id === endingId) || story.endings[story.endings.length - 1];
    state.chapter = state.chapter || ENGINE.createChapterState(state.profile, state.band);
    state.chapter.endingId = safeEnding.id;
    saveState();
    $('endingTitle').textContent = safeEnding.title;
    $('endingText').textContent = safeEnding.description;
    $('endingEyebrow').textContent = safeEnding.id === 'bad' ? 'CHAPTER ENDED EARLY' : 'CHAPTER COMPLETE';
    document.querySelector('.ending-card').className = `card ending-card ${safeEnding.id}`;
    const evidence = state.chapter.evidence || [];
    const independent = evidence.filter((entry) => entry.evidence === 'independent').length;
    if (state.chapter.storyId === 'rules_horror') {
      $('endingStats').innerHTML = `
        <div class="stat"><b>${escapeHtml(state.chapter.rules_outcome || '未选择')}</b><span>规则决策</span></div>
        <div class="stat"><b>${state.chapter.unsafe_rule_action ? '是' : '否'}</b><span>违反现行规则</span></div>
        <div class="stat"><b>${independent}</b><span>独立证据</span></div>
      `;
    } else {
      $('endingStats').innerHTML = `
        <div class="stat"><b>${state.chapter.bag_status === 'recovered' ? '已取回' : state.chapter.bag_status === 'pending_delivery' ? '配送中' : '未完成'}</b><span>行李</span></div>
        <div class="stat"><b>${state.chapter.meeting_confirmed ? '已确认' : '未确认'}</b><span>接机</span></div>
        <div class="stat"><b>${independent}</b><span>独立表达证据</span></div>
      `;
    }
    $('btnEndingRetry').hidden = safeEnding.id !== 'bad';
    showScreen('screenEnding');
  }

  function retryBadEnding() {
    const ending = activeStory().endings.find((entry) => entry.id === 'bad');
    state.chapter.sceneId = ending && ending.retryTo ? ending.retryTo : 'CH1-S5C';
    state.chapter.itemIndex = 0;
    state.chapter.left_pickup_without_confirmation = false;
    state.chapter.unsafe_rule_action = false;
    state.chapter.rules_outcome = null;
    state.chapter.endingId = null;
    saveState();
    showScreen('screenChapter');
    renderChapterItem();
  }

  function getVoices() {
    try {
      return root.speechSynthesis ? root.speechSynthesis.getVoices().filter((voice) => /^en/i.test(voice.lang)) : [];
    } catch (error) {
      return [];
    }
  }

  function pickVoice(kind) {
    const voices = getVoices();
    const female = ['samantha', 'ava', 'aria', 'jenny', 'zira', 'female'];
    const male = ['daniel', 'alex', 'brian', 'guy', 'male'];
    const wanted = kind === 'driver' || kind === 'baggage' ? male : female;
    return voices.find((voice) => wanted.some((name) => voice.name.toLowerCase().includes(name))) || voices[0] || null;
  }

  function speakText(text, kind, band) {
    if (!text || !root.speechSynthesis || !root.SpeechSynthesisUtterance) {
      toast('当前浏览器不能播放语音，请先看屏幕文本。');
      return;
    }
    const inputId = recognitionInputId;
    const wasListening = micDesired || Boolean(recognition) || recognitionRunning;
    stopMic();
    logMic('audio:session-stop', { inputId, wasListening, reason: 'tts-start' });
    activeUtterance = null;
    root.speechSynthesis.cancel();
    const utterance = new root.SpeechSynthesisUtterance(text);
    activeUtterance = utterance;
    ttsResumeReady = false;
    const voice = pickVoice(kind);
    if (voice) utterance.voice = voice;
    utterance.lang = voice ? voice.lang : 'en-US';
    utterance.rate = currentSpeechRate().value;
    utterance.pitch = kind === 'driver' ? 0.9 : 1;
    utterance.onend = () => {
      if (activeUtterance !== utterance) return;
      activeUtterance = null;
      ttsResumeReady = true;
      logMic('tts:end', { text });
    };
    utterance.onerror = (event) => {
      if (activeUtterance !== utterance) return;
      activeUtterance = null;
      ttsResumeReady = true;
      logMic('tts:error', { error: event && event.error, message: event && event.message });
      toast('英文播放失败，可以再点一次或直接阅读文本。');
    };
    logMic('tts:start', { text, voice: voice ? voice.name : '', rate: utterance.rate });
    root.speechSynthesis.speak(utterance);
  }

  function micButtonFor(inputId) {
    if (inputId === 'answerInput') return $('btnMic');
    if (inputId === 'chapterAnswer' || inputId === 'chapterCheckInput') return $('btnChapterMic');
    return null;
  }

  function answerUiReady(inputId) {
    const box = inputId === 'answerInput'
      ? $('answerBox')
      : inputId === 'chapterCheckInput'
        ? $('chapterCheckBox')
        : $('chapterAnswerBox');
    const submit = inputId === 'answerInput'
      ? $('btnSubmitAnswer')
      : inputId === 'chapterCheckInput'
        ? $('btnSubmitChapterCheck')
        : $('btnSubmitChapterAnswer');
    if (!box || !submit || box.hidden || submit.disabled) return false;
    const screen = box.closest('.screen');
    return !screen || !screen.hidden;
  }

  function updateMicUi() {
    const button = micButtonFor(recognitionInputId);
    if (!button) return;
    if (!answerUiReady(recognitionInputId)) {
      button.classList.remove('on');
      button.setAttribute('aria-pressed', 'false');
      button.disabled = true;
      button.textContent = $('btnChapterContinue').hidden ? '等待下一题' : '点“继续”后恢复';
      return;
    }
    button.disabled = false;
    button.classList.toggle('on', micDesired);
    button.setAttribute('aria-pressed', String(micDesired));
    button.textContent = micDesired
      ? recognitionRunning ? '正在听 · 点一下停止' : '持续聆听已开启 · 点一下停止'
      : '开始说';
  }

  function clearRecognitionRestart() {
    if (recognitionRestartTimer) clearTimeout(recognitionRestartTimer);
    recognitionRestartTimer = null;
  }

  function clearRecognitionWatchdog() {
    if (recognitionWatchdogTimer) clearTimeout(recognitionWatchdogTimer);
    recognitionWatchdogTimer = null;
  }

  function showMicStatus(message) {
    const feedback = recognitionInputId === 'answerInput' ? $('feedback') : $('chapterFeedback');
    if (!feedback) return;
    feedback.className = 'feedback warn';
    feedback.textContent = message;
  }

  function stopMicWithStatus(message) {
    const inputId = recognitionInputId;
    logMic('mic:stopped', { inputId, reason: message });
    micDesired = false;
    pauseRecognition();
    if (!inputId) return;
    const feedback = inputId === 'answerInput' ? $('feedback') : $('chapterFeedback');
    if (!feedback) return;
    feedback.className = 'feedback warn';
    feedback.textContent = message;
  }

  function setMicTarget(inputId, submitFn, autoStart) {
    const changed = recognitionInputId !== inputId;
    if (changed) pauseRecognition();
    recognitionInputId = inputId;
    recognitionSubmitFn = submitFn;
    updateMicUi();
    if (autoStart !== false) resumeRecognitionIfDesired();
  }

  function pauseRecognition() {
    clearRecognitionRestart();
    clearRecognitionWatchdog();
    const current = recognition;
    recognition = null;
    recognitionRunning = false;
    if (current) {
      try { current.abort(); } catch (error) {}
    }
    updateMicUi();
  }

  function stopMic() {
    micDesired = false;
    recognitionEmptyEnds = 0;
    pauseRecognition();
    recognitionInputId = '';
    recognitionSubmitFn = null;
  }

  function scheduleRecognitionRestart() {
    clearRecognitionRestart();
    if (!micDesired || !recognitionInputId || !recognitionSubmitFn || !answerUiReady(recognitionInputId)) return;
    recognitionRestartTimer = setTimeout(() => {
      recognitionRestartTimer = null;
      startRecognitionSession();
    }, 50);
  }

  function startRecognitionSession() {
    if (!micDesired || recognition || activeUtterance || !answerUiReady(recognitionInputId)) return;
    const Recognizer = root.SpeechRecognition || root.webkitSpeechRecognition;
    if (!Recognizer) {
      toast('当前浏览器不支持语音识别，可以先用文本输入。');
      stopMic();
      return;
    }
    const sessionId = ++micSessionSeq;
    let session;
    let sessionSubmitted = false;
    let sessionHeardText = false;
    try {
      session = new Recognizer();
      recognition = session;
      logMic('rec:create', { sessionId, inputId: recognitionInputId });
      session.lang = 'en-US';
      session.continuous = true;
      session.interimResults = true;
      session.maxAlternatives = 1;
      session.onstart = () => {
        if (recognition !== session) return;
        logMic('rec:onstart', { sessionId });
        recognitionRunning = true;
        updateMicUi();
      };
      session.onaudiostart = () => logMic('rec:audiostart', { sessionId });
      session.onsoundstart = () => logMic('rec:soundstart', { sessionId });
      session.onspeechstart = () => logMic('rec:speechstart', { sessionId });
      session.onspeechend = () => logMic('rec:speechend', { sessionId });
      session.onsoundend = () => logMic('rec:soundend', { sessionId });
      session.onaudioend = () => logMic('rec:audioend', { sessionId });
      session.onresult = (event) => {
        if (recognition !== session) return;
        let finalText = '';
        let interimText = '';
        for (let index = event.resultIndex || 0; index < event.results.length; index++) {
          const result = event.results[index];
          const transcript = result && result[0] ? result[0].transcript : '';
          if (result && result.isFinal) finalText += transcript;
          else interimText += transcript;
        }
        const text = (finalText || interimText).trim();
        if (!text) return;
        logMic('rec:result', {
          sessionId,
          final: Boolean(finalText),
          transcript: text,
          resultIndex: event.resultIndex || 0
        });
        sessionHeardText = true;
        recognitionEmptyEnds = 0;
        clearRecognitionWatchdog();
        $(recognitionInputId).value = text;
        if (finalText && recognitionSubmitFn) {
          sessionSubmitted = true;
          recognitionSubmitFn();
        } else {
          recognitionWatchdogTimer = setTimeout(() => {
            recognitionWatchdogTimer = null;
            if (recognition !== session || sessionSubmitted) return;
            logMic('rec:interim-submit', { sessionId, transcript: $(recognitionInputId).value });
            sessionSubmitted = true;
            if (recognitionSubmitFn) recognitionSubmitFn();
            if (recognition === session) {
              try { session.stop(); } catch (error) {}
            }
          }, 3000);
        }
      };
      session.onerror = (event) => {
        if (recognition !== session) return;
        const code = event && event.error;
        logMic('rec:error', { sessionId, error: code || '', message: event && event.message });
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          stopMicWithStatus('麦克风权限不可用。可以点麦克风重试，或直接输入文字。');
          return;
        }
        showMicStatus('语音识别暂时失败，正在重试；也可以直接输入文字。');
      };
      session.onend = () => {
        if (recognition !== session) return;
        logMic('rec:onend', { sessionId, heardText: sessionHeardText, submitted: sessionSubmitted });
        clearRecognitionWatchdog();
        if (!sessionSubmitted && sessionHeardText && recognitionSubmitFn) {
          sessionSubmitted = true;
          recognitionSubmitFn();
        }
        recognition = null;
        recognitionRunning = false;
        updateMicUi();
        if (!sessionHeardText) recognitionEmptyEnds += 1;
        if (recognitionEmptyEnds >= 2) {
          stopMicWithStatus('连续两次没有收到语音结果。可以点麦克风重试，或直接输入文字。');
          return;
        }
        if (micDesired && answerUiReady(recognitionInputId)) scheduleRecognitionRestart();
      };
      session.start();
      logMic('rec:start-called', { sessionId });
      recognitionRunning = true;
      updateMicUi();
      clearRecognitionWatchdog();
      recognitionWatchdogTimer = setTimeout(() => {
        if (recognition !== session) return;
        logMic('watchdog:timeout', { sessionId, timeoutMs: 9000 });
        stopMicWithStatus('没有收到语音结果，麦克风已暂停。可以点麦克风重试，或直接输入文字。');
      }, 9000);
    } catch (error) {
      logMic('rec:start-error', { sessionId, name: error.name, message: error.message });
      if (recognition === session) recognition = null;
      clearRecognitionWatchdog();
      recognitionRunning = false;
      updateMicUi();
      toast('麦克风暂时不可用，可以先用文本输入。');
    }
  }

  function resumeRecognitionIfDesired() {
    if (!micDesired || !recognitionInputId || !recognitionSubmitFn) {
      updateMicUi();
      return;
    }
    if (!answerUiReady(recognitionInputId)) {
      pauseRecognition();
      return;
    }
    startRecognitionSession();
  }

  function startRecognition(inputId, submitFn) {
    logMic('mic:click', {
      inputId,
      supported: Boolean(root.SpeechRecognition || root.webkitSpeechRecognition),
      wasDesired: micDesired
    });
    if (activeUtterance) {
      toast('英文播放结束后再点“开始说”。');
      return;
    }
    if (micDesired && recognitionInputId === inputId) {
      logMic('mic:toggle-off', { inputId });
      stopMic();
      return;
    }
    if (ttsResumeReady) {
      logMic('mic:resume-after-tts', { inputId });
      ttsResumeReady = false;
    }
    micDesired = true;
    recognitionEmptyEnds = 0;
    recognitionInputId = inputId;
    recognitionSubmitFn = submitFn;
    pauseRecognition();
    updateMicUi();
    resumeRecognitionIfDesired();
    if (micDesired) toast('正在听；9 秒没有结果会自动暂停，也可以直接输入文字。');
  }

  function exportSave() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `english-course-save-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  function openLookup(data) {
    hintShown = true;
    lookupSpeech = data.speech;
    $('lookupType').textContent = data.type;
    $('lookupTerm').textContent = data.term;
    $('lookupMeaning').textContent = data.meaning || '暂无释义';
    $('lookupNote').textContent = data.note || '';
    $('lookupBreakdown').innerHTML = data.type === 'WORD' ? '' : renderLookupWordsOnly(data.term);
    $('lookupPanel').hidden = false;
  }

  function openOptionHelp(option) {
    openLookup({
      type: 'OPTION',
      term: option.label,
      meaning: LOOKUP.translateSentence(option.label) || '暂未收录该选项的整句翻译',
      note: '这里只解释这个选项，不提示它是否是正确答案。可以继续点击里面的词。',
      speech: option.label
    });
  }

  function handleLookupClick(event) {
    const token = event.target.closest('.lookup-token');
    if (token) {
      const entry = LOOKUP.lookup(token.dataset.lookupTerm);
      openLookup({
        type: entry && entry.type === 'phrase' ? 'PHRASE' : 'WORD',
        term: token.dataset.lookupText,
        meaning: entry ? entry.zh : '暂无词义记录',
        note: entry ? entry.note || '' : '这个词还没有收录释义。',
        speech: token.dataset.lookupText
      });
      return;
    }
    const sentence = event.target.closest('.sentence-lookup');
    if (sentence) {
      const holder = sentence.closest('.interactive-english');
      openLookup({
        type: 'SENTENCE',
        term: holder.dataset.sentenceEn,
        meaning: holder.dataset.sentenceZh || '暂无整句翻译',
        note: '带下划线的词或短语可以分别点击查看。',
        speech: holder.dataset.sentenceEn
      });
    }
  }

  function importSaveFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!parsed || typeof parsed !== 'object') throw new Error('bad save');
        state = normalizeLoadedState(parsed);
        saveState();
        hydrateProfile();
        renderHome();
        toast('存档已导入。');
      } catch (error) {
        toast('存档文件无法识别。');
      }
    };
    reader.readAsText(file);
  }

  function bindEvents() {
    ['profileName', 'profilePurpose', 'profileStay', 'profileLodging', 'profileCity', 'bandSelect'].forEach((id) => {
      $(id).addEventListener('change', readProfile);
      if ($(id).tagName === 'INPUT') $(id).addEventListener('blur', readProfile);
    });
    $('btnSpeechRate').addEventListener('click', cycleSpeechRate);
    $('btnHome').addEventListener('click', renderHome);
    $('btnBaseCamp').addEventListener('click', renderCamp);
    $('btnHandbook').addEventListener('click', () => {
      $('handbookSearch').value = '';
      renderHandbook('');
    });
    $('btnHandbookHome').addEventListener('click', renderHome);
    $('handbookSearch').addEventListener('input', () => renderHandbook($('handbookSearch').value));
    $('btnCampHome').addEventListener('click', renderHome);
    $('btnChapterOne').addEventListener('click', renderChapterStart);
    $('btnRulesStory').addEventListener('click', renderRulesStart);
    $('btnStartChapter').addEventListener('click', startChapterNew);
    $('btnStartRules').addEventListener('click', startRulesStory);
    $('btnContinueChapter').addEventListener('click', continueChapter);
    $('btnContinueRules').addEventListener('click', continueRulesStory);
    $('btnChapterMap').addEventListener('click', () => {
      if (state.chapter && state.chapter.storyId === 'rules_horror') renderRulesStart();
      else renderChapterStart();
    });
    $('btnSkipNode').addEventListener('click', skipCurrentCampItem);
    $('btnContinue').addEventListener('click', continueLesson);
    $('btnSubmitAnswer').addEventListener('click', submitCampAnswer);
    $('btnHint').addEventListener('click', () => {
      const step = lesson.item.steps[lesson.index];
      renderLessonHint(step);
    });
    $('btnMic').addEventListener('click', () => startRecognition('answerInput', submitCampAnswer));
    $('btnSpeak').addEventListener('click', () => speakText(currentSpeakText, currentSpeakKind, lesson ? lesson.item.band : state.band));
    $('btnChapterContinue').addEventListener('click', chapterContinue);
    $('btnSubmitChapterAnswer').addEventListener('click', submitChapterAnswer);
    $('btnSubmitChapterCheck').addEventListener('click', submitChapterCheck);
    $('btnChapterHint').addEventListener('click', () => {
      const scene = currentScene();
      const item = scene && scene.items[state.chapter.itemIndex];
      if (item) showChapterHint(item);
    });
    $('btnChapterMic').addEventListener('click', () => {
      const checkActive = !$('chapterCheckBox').hidden;
      if (checkActive) startRecognition('chapterCheckInput', submitChapterCheck);
      else startRecognition('chapterAnswer', submitChapterAnswer);
    });
    $('btnChapterSpeak').addEventListener('click', () => speakText(currentSpeakText, currentSpeakKind, state.chapter ? state.chapter.band : state.band));
    $('btnEndingHome').addEventListener('click', renderHome);
    $('btnEndingRetry').addEventListener('click', retryBadEnding);
    $('btnExport').addEventListener('click', exportSave);
    $('btnImport').addEventListener('click', () => $('importSave').click());
    $('importSave').addEventListener('change', () => {
      if ($('importSave').files[0]) importSaveFile($('importSave').files[0]);
      $('importSave').value = '';
    });
    $('btnReset').addEventListener('click', () => {
      if (!root.confirm || !root.confirm('清空本机原型记录？已导出存档不受影响。')) return;
      state = defaultState();
      saveState();
      renderHome();
      toast('原型记录已清空。');
    });
    $('btnInstructionZh').addEventListener('click', () => {
      const showZh = $('instructionZh').hidden;
      $('instructionZh').hidden = !showZh;
      $('instructionEn').hidden = showZh;
      $('btnInstructionZh').textContent = showZh ? 'English' : '中文说明';
    });
    $('btnMicLog').addEventListener('click', openMicLog);
    $('btnMicLogClose').addEventListener('click', () => { $('micLogPanel').hidden = true; });
    $('micLogPanel').addEventListener('click', (event) => {
      if (event.target === $('micLogPanel')) $('micLogPanel').hidden = true;
    });
    $('btnMicProbe').addEventListener('click', probeMicrophone);
    $('btnMicLogCopy').addEventListener('click', copyMicLog);
    $('btnMicLogClear').addEventListener('click', () => {
      micLogEntries = [];
      micLogStartedAt = Date.now();
      logMic('log:clear');
      renderMicLog();
    });
    document.addEventListener('click', handleLookupClick);
    $('btnLookupClose').addEventListener('click', () => { $('lookupPanel').hidden = true; });
    $('lookupPanel').addEventListener('click', (event) => {
      if (event.target === $('lookupPanel')) $('lookupPanel').hidden = true;
    });
    $('btnLookupSpeak').addEventListener('click', () => {
      speakText(lookupSpeech, 'officer', state.chapter ? state.chapter.band : state.band);
    });
  }

  function init() {
    if (mounted) return;
    mounted = true;
    syncBuildVersion();
    state = loadState();
    bindEvents();
    hydrateProfile();
    renderHome();
  }

  root.CourseApp = {
    init,
    getState() { return state; },
    getMicLog
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof globalThis !== 'undefined' ? globalThis : this);
