const byId = (id) => document.getElementById(id);
const audio = byId('audio');
const storagePrefix = 'pte-we-audio-v1:';
const defaults = { selection: [17, 43], rate: 1, repeats: 1, loop: false, wait: 10 };

function readStored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(storagePrefix + key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    if (value === null) localStorage.removeItem(storagePrefix + key);
    else localStorage.setItem(storagePrefix + key, JSON.stringify(value));
  } catch {
    // Playback remains available if local storage is disabled.
  }
}

const settings = { ...defaults, ...readStored('settings', {}) };
const marks = readStored('marks', {});
let essays = [];
const byEssay = new Map();
const bySegment = new Map();
let session = null;
let currentTrack = null;
let pendingSeek = null;
let loadGeneration = 0;
let savedAt = 0;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, action) {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function link(text, className, href) {
  const node = el('a', className, text);
  node.href = href;
  return node;
}

function clock(seconds) {
  const value = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

function dateKey(days = 0) {
  const now = new Date();
  now.setDate(now.getDate() + days);
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-');
}

function selectedEssays() {
  return essays.filter((essay) => settings.selection.includes(essay.id));
}

function dueItems() {
  const today = dateKey();
  return [...bySegment.keys()].filter((key) => marks[key]?.due && marks[key].due <= today);
}

function prioritize(keys) {
  const due = new Set(dueItems());
  const rank = (key) => !due.has(key) ? 2 : marks[key].difficult || marks[key].mark === 'again' ? 0 : 1;
  return [...keys].sort((first, second) => rank(first) - rank(second));
}

function saveSettings() {
  writeStored('settings', settings);
}

function showSelection() {
  const chosen = selectedEssays();
  for (const row of byId('essay-list').children) {
    const checked = settings.selection.includes(Number(row.dataset.id));
    row.classList.toggle('is-selected', checked);
    row.querySelector('input').checked = checked;
  }
  byId('select-action').textContent = chosen.length === essays.length ? '取消全选' : '全选';
  byId('selected-count').textContent = `已选 ${chosen.length} 篇`;
  const seconds = chosen.reduce((sum, essay) => sum + essay.audio.duration, 0);
  byId('queue-summary').textContent = chosen.length
    ? `一轮约 ${clock(seconds * settings.repeats / settings.rate)}${settings.loop ? ' · 循环' : ''}`
    : '勾选篇目后即可播放。';
  for (const id of ['start-full', 'start-review']) byId(id).disabled = !chosen.length;
  const due = dueItems();
  byId('due').hidden = !due.length;
  byId('due').textContent = `待复习 · ${due.length} 段`;
  showResume();
}

function buildLibrary() {
  byId('essay-count').textContent = `${essays.length} 篇`;
  const rows = essays.map((essay) => {
    const row = el('li', 'essay-row');
    row.dataset.id = essay.id;
    const label = el('label', 'essay-check');
    const check = el('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', `勾选 #${essay.id} ${essay.title}`);
    check.addEventListener('change', () => {
      settings.selection = settings.selection.filter((id) => id !== essay.id);
      if (check.checked) settings.selection.push(essay.id);
      saveSettings();
      showSelection();
    });
    label.append(check);
    const title = link('', 'essay-link', `#read/${essay.id}`);
    const titleLine = el('span', 'essay-title');
    titleLine.append(el('span', 'essay-id', `#${essay.id}`), document.createTextNode(essay.title));
    const subtitle = el('span', 'essay-en', essay.titleEn);
    subtitle.lang = 'en';
    title.append(titleLine, subtitle);
    const tools = el('div', 'essay-tools');
    const map = link('思维导图', 'essay-map-link', `#read/${essay.id}/map`);
    map.setAttribute('aria-label', `思维导图 · #${essay.id} ${essay.title}`);
    tools.append(map, el('span', 'essay-duration', clock(essay.audio.duration)));
    row.append(label, title, tools);
    return row;
  });
  byId('essay-list').replaceChildren(...rows);
  byId('loading').hidden = true;
  byId('select-action').hidden = false;
  showSelection();
}

function makeHeading(title, description) {
  const intro = el('div', 'intro');
  intro.append(el('h1', '', title), el('p', '', description));
  return intro;
}

function makeMindMap(essay) {
  const card = el('section', 'panel mind-map');
  card.id = 'essay-map';
  card.setAttribute('aria-labelledby', 'essay-map-title');
  const toolbar = el('div', 'map-toolbar');
  const heading = el('h2', '', '思维导图');
  heading.id = 'essay-map-title';
  const hint = el('p', 'hint', '先看整篇路线，再点开一段看论证细节。');
  const diagram = el('div', 'map-diagram');
  const root = el('div', 'map-root');
  root.append(el('p', 'map-topic', `#${essay.id} ${essay.title}`),
    el('p', 'map-question', essay.mindMap.question));
  const branches = el('ol', 'map-branches');
  const details = el('div', 'map-details');
  const nodes = [];
  const overviewCues = [];
  let activeBranch = -1;
  let masked = false;

  function selectBranch(index) {
    activeBranch = masked || activeBranch === index ? -1 : index;
    for (const [position, { toggle, indicator, panel, setOriginals }] of nodes.entries()) {
      const open = position === activeBranch;
      toggle.setAttribute('aria-expanded', String(open));
      indicator.textContent = open ? '−' : '+';
      panel.hidden = !open;
      if (!open) setOriginals(false);
    }
  }

  const mask = button('遮住线索', 'mini map-mask', () => {
    masked = !masked;
    card.dataset.masked = String(masked);
    mask.textContent = masked ? '显示线索' : '遮住线索';
    hint.textContent = masked ? '看题目，按段落顺序回想。' : '先看整篇路线，再点开一段看论证细节。';
    for (const cue of overviewCues) cue.hidden = masked;
    for (const { toggle } of nodes) toggle.disabled = masked;
    selectBranch(-1);
  });
  toolbar.append(heading, mask);

  for (const [index, step] of essay.mindMap.branches.entries()) {
    const segment = essay.paragraphs[index];
    const branch = el('li', 'map-branch');
    const toggle = button('', 'map-node', () => selectBranch(index));
    const nodeHead = el('span', 'map-node-heading');
    const indicator = el('span', 'map-indicator', '+');
    indicator.setAttribute('aria-hidden', 'true');
    nodeHead.append(el('span', 'map-node-label', step.label), indicator);
    toggle.append(nodeHead);
    const summary = el('span', 'map-summary');
    for (const [position, text] of step.summary.entries()) {
      const line = el('span', 'map-summary-line');
      const cue = el('span', 'map-summary-text', text);
      if (step.summary.length > 1) line.append(el('span', 'map-summary-number', `${position + 1}.`));
      line.append(cue);
      summary.append(line);
      overviewCues.push(cue);
    }
    toggle.append(summary);
    toggle.id = `map-branch-${index + 1}`;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', `map-detail-${index + 1}`);
    branch.append(toggle);
    branches.append(branch);

    const panel = el('section', 'map-detail');
    panel.id = `map-detail-${index + 1}`;
    panel.hidden = true;
    panel.setAttribute('aria-labelledby', toggle.id);
    const panelHeading = el('div', 'map-detail-heading');
    const actions = el('div', 'map-detail-actions');
    const originals = [];
    const originalToggle = button('看原句', 'mini map-show-originals', () =>
      setOriginals(originalToggle.getAttribute('aria-expanded') !== 'true'));

    function setOriginals(show) {
      originalToggle.setAttribute('aria-expanded', String(show));
      originalToggle.textContent = show ? '收起原句' : '看原句';
      for (const line of originals) line.hidden = !show;
    }

    function makeRows(rows, cue) {
      const list = el('dl', 'map-rows');
      for (const [position, row] of rows.entries()) {
        const item = el('div', 'map-row');
        const content = el('dd', '', row.zh);
        if (position === 0 && cue) {
          const key = el('strong', 'map-key', cue);
          key.lang = 'en';
          content.append(key);
        }
        for (const sentence of row.originals) {
          const original = el('p', 'map-original', sentence);
          original.lang = 'en';
          original.hidden = true;
          content.append(original);
          originals.push(original);
        }
        item.append(el('dt', 'map-role-label', row.label), content);
        list.append(item);
      }
      return list;
    }

    actions.append(originalToggle, button('听本段', 'mini map-listen', () => startSegment(essay.id, segment.index)));
    panelHeading.append(el('h3', '', step.label), actions);
    panel.append(panelHeading);
    if (step.before.length) panel.append(makeRows(step.before));
    for (const [pointIndex, group] of step.points.entries()) {
      const point = el('section', 'map-point');
      const title = step.points.length > 1 ? `${pointIndex + 1}. ${group.title}` : group.title;
      point.append(el('h4', '', title), makeRows(group.rows, group.cue));
      panel.append(point);
    }
    if (step.after.length) panel.append(makeRows(step.after));
    setOriginals(false);
    details.append(panel);
    nodes.push({ toggle, indicator, panel, setOriginals });
  }

  diagram.append(root, branches);
  card.append(toolbar, hint, diagram, details);
  return card;
}

function buildReader(essay) {
  const view = byId('reader-view');
  const actions = el('div', 'reader-actions');
  actions.append(
    button('播放本篇', 'primary', () => startFull([essay.id])),
    button('复习本篇中间两段', 'secondary', () => startReview(reviewKeys([essay]))),
  );
  const recent = resumeData();
  if (!session && recent?.track.essay.id === essay.id) {
    actions.append(button('继续上次播放', 'secondary', restore));
  }
  const prompt = el('section', 'panel reader-prompt');
  const promptText = el('p', '', essay.prompt);
  promptText.lang = 'en';
  prompt.append(el('h2', '', '英文原题'), promptText);
  if (essay.promptZh) prompt.append(el('p', 'translation', essay.promptZh));
  const body = el('div', 'panel');
  for (const segment of essay.paragraphs) {
    const part = el('section', 'paragraph');
    const head = el('div', 'paragraph-head');
    head.append(el('h2', '', segment.label),
      button(`播放${segment.label}`, 'mini', () => startSegment(essay.id, segment.index)));
    const text = el('p');
    text.lang = 'en';
    text.append(...segment.runs.map((run) => run.bold ? el('strong', '', run.text) : document.createTextNode(run.text)));
    part.append(head, text);
    body.append(part);
  }
  view.replaceChildren(link('‹ 返回篇目', 'back-link', '#library'),
    makeHeading(`#${essay.id} ${essay.title}`, essay.titleEn), actions, prompt, makeMindMap(essay), body);
  if (essay.notes.length) {
    const notes = el('details', 'panel notes');
    notes.append(el('summary', '', '词汇笔记'), ...essay.notes.map((note) => el('p', '', note)));
    view.append(notes);
  }
  const source = link('查看飞书原文', 'source', essay.source);
  source.target = '_blank';
  source.rel = 'noopener';
  view.append(source);
}

function reviewKeys(items) {
  return prioritize(items.flatMap((essay) => essay.paragraphs.filter((segment) => segment.review)
    .map((segment) => `${essay.id}:${segment.index}`)));
}

function showRoute() {
  const hash = location.hash;
  const readId = Number(/^#read\/(\d+)(?:\/map)?$/.exec(hash)?.[1]);
  const activeEssay = byEssay.get(readId);
  const view = activeEssay ? 'reader' : hash === '#review' ? 'review' : 'library';
  document.body.dataset.view = view;
  byId('library-view').hidden = view !== 'library';
  byId('reader-view').hidden = view !== 'reader';
  byId('review-view').hidden = view !== 'review';
  byId('queue').hidden = view !== 'library' || !essays.length;
  byId('library-tab').toggleAttribute('aria-current', view !== 'review');
  byId('review-tab').toggleAttribute('aria-current', view === 'review');
  (view === 'review' ? byId('review-tab') : byId('library-tab')).setAttribute('aria-current', 'page');
  if (activeEssay) {
    buildReader(activeEssay);
    if (hash.endsWith('/map')) requestAnimationFrame(() => byId('essay-map')?.scrollIntoView());
  }
  if (view === 'review') buildReview();
  if (view === 'library' && essays.length) showSelection();
}

function openReview() {
  if (location.hash !== '#review') location.hash = 'review';
  showRoute();
}

function makeWaitControl() {
  const label = el('label', 'wait-label', '回想时间');
  const select = el('select');
  for (const seconds of [10, 20]) {
    const option = el('option', '', `${seconds} 秒`);
    option.value = seconds;
    select.append(option);
  }
  select.value = settings.wait;
  select.addEventListener('change', () => changeWait(Number(select.value)));
  label.append(select);
  return label;
}

function buildReview() {
  const view = byId('review-content');
  const controls = el('div', 'review-controls');
  controls.append(makeWaitControl());
  if (session?.kind !== 'review' || session.finished) {
    const chosen = selectedEssays();
    const message = session?.kind === 'review' && session.finished ? '本轮复习完成。' :
      chosen.length ? `已选 ${chosen.length} 篇，共 ${chosen.length * 2} 段。` : '先在篇目页勾选要复习的作文。';
    const panel = el('div', 'panel');
    const actions = el('div', 'review-actions');
    const start = button('开始复习所选', 'primary', () => startReview(reviewKeys(selectedEssays())));
    start.disabled = !chosen.length;
    actions.append(start);
    if (!session && resumeData()?.session.kind === 'review') {
      actions.append(button('继续上次复习', 'secondary', restore));
    }
    if (dueItems().length) actions.append(button('复习到期段落', 'secondary', startDue));
    panel.append(el('p', '', message), actions);
    view.replaceChildren(controls, panel);
    return;
  }

  const { essay, segment } = bySegment.get(session.keys[session.cursor]);
  const card = el('article', 'panel review-card');
  const heading = el('div', 'review-top');
  heading.append(el('span', '', `#${essay.id} ${essay.title} · ${segment.label}`),
    el('span', '', `${session.cursor + 1} / ${session.keys.length}`));
  const status = el('output', 'review-status');
  status.id = 'review-status';
  const reveal = button('看答案', 'primary', revealAnswer);
  reveal.id = 'reveal';
  const answer = el('div', 'review-answer');
  answer.id = 'review-answer';
  for (const point of segment.review.points) {
    const line = el('div', 'point');
    const english = el('strong', '', point.key);
    english.lang = 'en';
    line.append(el('span', '', point.logic), english);
    answer.append(line);
  }
  const paragraph = el('details');
  const text = el('p', '', segment.text);
  text.lang = 'en';
  paragraph.append(el('summary', '', '展开英文原段'), text);
  const actions = el('div', 'review-actions');
  for (const [mark, title] of [['known', '想起来了'], ['again', '再练']]) {
    const choice = button(title, mark === 'known' ? 'primary' : 'secondary', () => recordReview(mark));
    choice.dataset.mark = mark;
    choice.setAttribute('aria-pressed', String(session.rating === mark));
    actions.append(choice);
  }
  const saved = el('p', 'hint');
  saved.id = 'saved-mark';
  saved.setAttribute('role', 'status');
  answer.append(paragraph, actions, saved);
  controls.append(link('看本篇思维导图', 'back-link', `#read/${essay.id}/map`));
  card.append(heading, el('h2', 'review-question', segment.review.question), status, reveal, answer);
  view.replaceChildren(controls, card);
  showReviewStage();
}

function showReviewStage() {
  const answer = byId('review-answer');
  if (!answer || session?.kind !== 'review' || session.finished || !currentTrack?.answerAt) return;
  const position = pendingSeek ?? audio.currentTime;
  const show = position >= currentTrack.answerAt - 0.06;
  answer.hidden = !show;
  byId('reveal').hidden = show;
  const countdownFrom = currentTrack.answerAt - session.wait;
  const message = show ? '听原段，核对刚才想起的内容。' : position < countdownFrom ?
    '先听问题' : `回想时间 · ${Math.ceil(currentTrack.answerAt - position)} 秒`;
  const status = byId('review-status');
  if (status.value !== message) status.value = message;
}

function revealAnswer() {
  if (!currentTrack?.answerAt) return;
  seekTo(currentTrack.answerAt);
  requestPlay();
  byId('review-answer')?.querySelector('button')?.focus({ preventScroll: true });
}

function changeWait(wait) {
  settings.wait = wait;
  saveSettings();
  if (session?.kind !== 'review' || session.finished) return;
  const position = pendingSeek ?? audio.currentTime;
  const cueEnd = currentTrack.answerAt - session.wait;
  const nextAt = cueEnd + wait;
  const seek = position < cueEnd ? position : position >= currentTrack.answerAt ?
    nextAt + position - currentTrack.answerAt : Math.min(position, nextAt);
  const wasPlaying = !audio.paused;
  session.wait = wait;
  loadTrack(seek, wasPlaying);
}

function recordReview(mark) {
  if (session?.kind !== 'review' || session.finished || byId('review-answer')?.hidden || session.rating === mark) return;
  const key = session.keys[session.cursor];
  const roundKey = session.cursor < session.originalLength;
  const due = dateKey(1);
  const previous = marks[key];
  const difficult = mark === 'again' || Boolean(previous?.due === due && previous.difficult);
  marks[key] = { mark, due, difficult };
  writeStored('marks', marks);
  session.rating = mark;
  if (roundKey) {
    session.keys = session.keys.slice(0, session.originalLength).concat(session.keys.slice(session.originalLength).filter((item) => item !== key));
    if (mark === 'again') session.keys.push(key);
  }
  for (const choice of byId('review-answer').querySelectorAll('[data-mark]')) {
    choice.setAttribute('aria-pressed', String(choice.dataset.mark === mark));
  }
  byId('review-content').querySelector('.review-top span:last-child').textContent =
    `${session.cursor + 1} / ${session.keys.length}`;
  byId('saved-mark').textContent = mark === 'known' ? (difficult ? '已记下，明天再检查一次。' : '已记下，明天可以抽查。') :
    roundKey ? '已加入本轮末尾，明天优先复习。' : '已记下，明天优先复习。';
  showSelection();
  saveResume();
}

function startFull(ids) {
  if (!ids.length) return;
  session = { kind: 'full', ids, cursor: 0, round: 1, repeats: settings.repeats, loop: settings.loop };
  loadTrack();
}

function startSegment(id, index) {
  session = { kind: 'segment', id, index };
  loadTrack();
}

function startReview(keys) {
  if (!keys.length) return;
  session = { kind: 'review', keys, cursor: 0, originalLength: keys.length, wait: settings.wait };
  loadTrack();
  openReview();
}

function startDue() {
  const ordered = prioritize(dueItems());
  const group = [...new Set(ordered.map((key) => key.split(':')[0]))].slice(0, 2);
  startReview(ordered.filter((key) => group.includes(key.split(':')[0])));
}

function describeTrack(state) {
  if (state.kind === 'review') {
    const match = bySegment.get(state.keys?.[state.cursor]);
    if (!match) return null;
    const { essay, segment } = match;
    return { ...segment.review.audio[state.wait], essay, label: `${segment.label} · 快速复习` };
  }
  const essay = byEssay.get(state.kind === 'full' ? state.ids?.[state.cursor] : state.id);
  if (!essay) return null;
  if (state.kind === 'segment') {
    const segment = essay.paragraphs.find((part) => part.index === state.index);
    return segment ? { ...segment.audio, essay, label: segment.label } : null;
  }
  return { ...essay.audio, essay,
    label: `全文 · ${state.cursor + 1}/${state.ids.length} · 第 ${state.round}/${state.repeats} 遍` };
}

function resumeData() {
  const recent = readStored('resume', null);
  if (!recent?.session || !recent.track) return null;
  if (!['full', 'segment', 'review'].includes(recent.session.kind)) return null;
  const track = describeTrack(recent.session);
  if (!track?.src) return null;
  return { ...recent, track, seconds: track.src === recent.track ? recent.seconds : 0 };
}

function showResume() {
  const recent = resumeData();
  byId('resume').hidden = !recent || Boolean(session && !session.finished);
  if (recent) byId('resume').textContent = `继续听 #${recent.track.essay.id} · ${clock(recent.seconds)}`;
}

function saveResume() {
  if (!session || !currentTrack || session.finished) return;
  writeStored('resume', { session, track: currentTrack.src, seconds: pendingSeek ?? audio.currentTime });
}

function restore() {
  const recent = resumeData();
  if (!recent) return;
  session = recent.session;
  if (session.kind === 'review') settings.wait = session.wait;
  loadTrack(recent.seconds);
  if (session.kind === 'review') openReview();
  if (session.kind === 'segment') location.hash = `read/${session.id}`;
}

function seekTo(seconds) {
  const position = Math.max(0, Math.min(seconds, currentTrack?.duration ?? 0));
  if (audio.readyState >= 1) {
    audio.currentTime = position;
    pendingSeek = null;
  } else {
    pendingSeek = position;
  }
  updateProgress();
  saveResume();
}

function applyRate() {
  const rate = session?.kind === 'review' ? 1 : settings.rate;
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
}

function requestPlay() {
  if (!currentTrack) return;
  const generation = loadGeneration;
  byId('play-error').textContent = '';
  audio.play().catch((error) => {
    if (generation !== loadGeneration || error.name === 'AbortError') return;
    byId('play-error').textContent = '播放未开始。点底栏播放键继续。';
  });
}

function loadTrack(seconds = 0, autoplay = true) {
  const track = describeTrack(session);
  if (!track?.src) {
    finish();
    return;
  }
  loadGeneration++;
  currentTrack = track;
  pendingSeek = seconds;
  audio.src = track.src;
  audio.load();
  applyRate();
  byId('play-error').textContent = '';
  byId('dock').hidden = false;
  document.body.classList.add('has-player');
  byId('now-title').textContent = `#${track.essay.id} ${track.essay.title}`;
  byId('now-detail').textContent = track.label;
  byId('next').disabled = session.kind === 'segment';
  updateMediaSession();
  updateTransport();
  updateProgress();
  saveResume();
  showResume();
  if (document.body.dataset.view === 'review') buildReview();
  if (autoplay) requestPlay();
}

function advance(manual = false) {
  if (!session || session.finished) return;
  if (session.kind === 'full') {
    if (!manual && session.round < session.repeats) session.round++;
    else if (session.cursor + 1 < session.ids.length || session.loop) {
      session.cursor = (session.cursor + 1) % session.ids.length;
      session.round = 1;
    } else {
      finish();
      return;
    }
  } else if (session.kind === 'review' && session.cursor + 1 < session.keys.length) {
    session.cursor++;
    session.rating = undefined;
  } else {
    finish();
    return;
  }
  loadTrack();
}

function finish() {
  if (!session) return;
  session.finished = true;
  audio.pause();
  writeStored('resume', null);
  byId('now-detail').textContent = session.kind === 'review' ? '本轮复习完成' : '播放完成';
  byId('next').disabled = true;
  showResume();
  updateTransport();
  if (document.body.dataset.view === 'review') buildReview();
}

function togglePlay() {
  if (!session) return;
  if (session.finished && session.kind === 'full') startFull(session.ids);
  else if (session.finished && session.kind === 'segment') {
    session.finished = false;
    loadTrack();
  } else if (session.finished) startReview(session.keys.slice(0, session.originalLength));
  else if (audio.error) loadTrack(pendingSeek ?? audio.currentTime);
  else if (audio.paused) requestPlay();
  else audio.pause();
}

function updateProgress() {
  if (!currentTrack) return;
  const elapsed = pendingSeek ?? audio.currentTime;
  const length = Number.isFinite(audio.duration) ? audio.duration : currentTrack.duration;
  byId('seek').max = length;
  byId('seek').value = elapsed;
  byId('elapsed').value = clock(elapsed);
  byId('total').value = clock(length);
  showReviewStage();
}

function updateTransport() {
  const label = audio.paused ? '播放' : '暂停';
  const toggle = byId('play-toggle');
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
  toggle.firstElementChild.textContent = audio.paused ? '▶' : 'Ⅱ';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: `#${currentTrack.essay.id} ${currentTrack.essay.title}`, artist: currentTrack.label, album: 'PTE 作文听读',
  });
  for (const [action, handler] of Object.entries({
    play: requestPlay, pause: () => audio.pause(), nexttrack: () => advance(true),
    seekto: (details) => seekTo(details.seekTime),
  })) {
    try { navigator.mediaSession.setActionHandler(action, action === 'nexttrack' && session.kind === 'segment' ? null : handler); }
    catch { /* Action availability depends on the browser and operating system. */ }
  }
}

audio.addEventListener('loadedmetadata', () => {
  if (pendingSeek !== null) seekTo(pendingSeek);
  applyRate();
});
audio.addEventListener('timeupdate', () => {
  updateProgress();
  if (Date.now() - savedAt > 1500) {
    saveResume();
    savedAt = Date.now();
  }
});
audio.addEventListener('ended', () => advance());
audio.addEventListener('play', updateTransport);
audio.addEventListener('pause', () => {
  updateTransport();
  saveResume();
});
audio.addEventListener('error', () => {
  if (currentTrack) byId('play-error').textContent = '音频加载失败，请检查网络后重试。';
});
window.addEventListener('pagehide', saveResume);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && essays.length) showSelection();
});
window.addEventListener('hashchange', () => {
  showRoute();
  window.scrollTo(0, 0);
});
byId('seek').addEventListener('input', (event) => seekTo(Number(event.target.value)));
byId('play-toggle').addEventListener('click', togglePlay);
byId('next').addEventListener('click', () => advance(true));
byId('start-full').addEventListener('click', () => startFull(selectedEssays().map((essay) => essay.id)));
byId('start-review').addEventListener('click', () => startReview(reviewKeys(selectedEssays())));
byId('due').addEventListener('click', startDue);
byId('resume').addEventListener('click', restore);
byId('select-action').addEventListener('click', () => {
  settings.selection = selectedEssays().length === essays.length ? [] : essays.map((essay) => essay.id);
  saveSettings();
  showSelection();
});

const settingInputs = { speed: 'rate', repeats: 'repeats', loop: 'loop' };
for (const [id, key] of Object.entries(settingInputs)) {
  const field = byId(id);
  if (key === 'loop') field.checked = settings[key];
  else field.value = settings[key];
  field.addEventListener('change', () => {
    settings[key] = key === 'loop' ? field.checked : Number(field.value);
    if (key === 'rate') applyRate();
    saveSettings();
    showSelection();
  });
}

try {
  const response = await fetch('./essays.json?v=map-overview', { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Essay data: ${response.status}`);
  ({ essays } = await response.json());
  for (const essay of essays) {
    byEssay.set(essay.id, essay);
    for (const segment of essay.paragraphs) {
      if (segment.review) bySegment.set(`${essay.id}:${segment.index}`, { essay, segment });
    }
  }
  settings.selection = settings.selection.filter((id) => byEssay.has(id));
  buildLibrary();
  showRoute();
} catch (error) {
  console.error(error);
  byId('loading').textContent = '篇目读取失败。检查网络后刷新页面。';
}
