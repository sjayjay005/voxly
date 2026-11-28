// Service worker: opens the reader and owns the single reading session.
// The reader (content script) talks to us over a Port; when the tab closes or navigates, the Port
// disconnects and everything is torn down — no orphaned audio, no lingering state.
import { createSystemEngine } from './system-engine.js';
import { createNeuralEngine } from './neural-engine.js';
import { createHybridEngine } from './hybrid-engine.js';
import { NEURAL_VOICES, DEFAULT_SETTINGS, favouritePatch } from './voices.js';
import * as queue from './queue.js';

const EXTRACT_FILES = ['lib/Readability.js', 'src/doc/model.js', 'src/reader/snapshot.js', 'src/reader/extract.js'];
const READER_FILES = [...EXTRACT_FILES, 'src/doc/tab-mark.js', 'src/doc/session.js',
                      'src/reader/view.js', 'src/reader/reader.js'];

// One reading session, any number of clients watching it: the reader overlay in a page, and the
// side panel, which outlives the page it started from. The session belongs to the document being
// read rather than to whoever connected, so closing a tab no longer has to stop the audio.
/** @type {Set<chrome.runtime.Port>} */
const clients = new Set();

/** @type {{sentences: string[], blockStarts: number[], index: number, state: string, engine: object, title: string, tabId: number|null, background: boolean} | null} */
let session = null;

const post = (port, msg) => { try { port.postMessage(msg); } catch {} };

const emit = (type, data) => {
  if (!session) return;
  if (type === 'sentence') session.index = data.index;
  if (type === 'state') { session.state = data.state; markTab(session, data.state); }
  // The panel has no copy of the document, so it needs the words as well as the index.
  const msg = type === 'sentence' && session.sentences[data.index] != null
    ? { type, ...data, text: session.sentences[data.index] }
    : { type, ...data };
  for (const port of clients) post(port, msg);
};

/** Enough for a client that just connected to render what is happening. */
const hasPanel = () => [...clients].some((p) => p.name === 'voxly-panel');

const snapshot = () => (session ? {
  title: session.title,
  total: session.sentences.length,
  index: session.index,
  state: session.state,
  text: session.sentences[session.index] || ''
} : null);

// The tab strip gets its mark from the content script (see src/doc/tab-mark.js). The toolbar
// icon is ours, so mark that too — it is what you see when you come back to the tab.
const BADGE = { playing: '\u25B6', buffering: '\u25CF', paused: '\u23F8' };
function markTab(s, state) {
  if (s.tabId == null) return;
  const text = BADGE[state] || '';
  chrome.action.setBadgeText({ tabId: s.tabId, text }).catch(() => {});
  if (text) chrome.action.setBadgeBackgroundColor({ tabId: s.tabId, color: '#5B3DF5' }).catch(() => {});
}

// The hybrid engine needs to know which engine an event came from — it follows the system
// voice's progress while the natural one generates. Everything still reaches the reader.
const taps = new Set();
const tap = (fn) => { taps.add(fn); return () => taps.delete(fn); };
const emitFrom = (who) => (type, data) => {
  for (const fn of [...taps]) fn(who, type, data);
  emit(type, data);
};

const engines = {
  system: createSystemEngine(emitFrom('system')),
  neural: createNeuralEngine(emitFrom('neural'))
};
engines.hybrid = createHybridEngine(emit, { system: engines.system, neural: engines.neural, tap });

const getSettings = () => chrome.storage.sync.get(DEFAULT_SETTINGS);

const VIEWER = 'src/viewer/viewer.html';
const WELCOME = 'src/welcome/welcome.html';

chrome.runtime.onInstalled.addListener(({ reason }) => {
  // The two best things about Voxly — the natural voice and the file-and-paste reader — are both
  // behind a menu nobody thinks to open, so say so once on install. Not on update: that would be rude.
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL(WELCOME) }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'voxly-read', title: 'Read this page with Voxly', contexts: ['page', 'selection'] });
    // On the toolbar icon, because it is about no page in particular.
    chrome.contextMenus.create({ id: 'voxly-open-file', title: 'Read a file or pasted text with Voxly\u2026', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'voxly-open-panel', title: 'Open the Voxly player', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'voxly-queue', title: 'Listen to this later', contexts: ['page', 'selection'] });
  });
});

const openViewer = () => chrome.tabs.create({ url: chrome.runtime.getURL(VIEWER) });

chrome.action.onClicked.addListener((tab) => openReader(tab));
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'voxly-queue') queuePage(tab);
  else if (info.menuItemId === 'voxly-open-file') openViewer();
  // sidePanel.open needs a user gesture; a context-menu click is one.
  else if (info.menuItemId === 'voxly-open-panel') chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  else openReader(tab);
});

async function openReader(tab) {
  if (!tab?.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: READER_FILES });
    await chrome.tabs.sendMessage(tab.id, { type: 'voxly:toggle' });
  } catch (e) {
    // chrome:// pages, the Web Store and Chrome's own PDF viewer don't allow extensions to run.
    // We cannot fetch the PDF ourselves without host permissions, so point at the file reader,
    // where someone can open their own copy.
    if (/\.pdf(?:[?#]|$)/i.test(tab.url || '')) {
      badgeUnreadable(tab.id, "Chrome blocks extensions on its PDF viewer \u2014 right-click the Voxly icon for the file reader");
    } else {
      badgeUnreadable(tab.id);
    }
  }
}

/**
 * Extract this page now and keep the text. We cannot fetch it later — that would need permission
 * to read every site — so the only moment the text is available is while the click that asked
 * for it still grants activeTab.
 */
async function queuePage(tab) {
  if (!tab?.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: EXTRACT_FILES });
    const [{ result: doc } = {}] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (globalThis.VX?.extract ? globalThis.VX.extract() : null)
    });
    if (!doc?.sentences?.length) return badgeUnreadable(tab.id, 'Voxly found no text to add');
    const entry = await queue.add(doc, tab.url);
    broadcastQueue();
    chrome.action.setBadgeText({ tabId: tab.id, text: '+' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#2F6B4F' }).catch(() => {});
    chrome.action.setTitle({ tabId: tab.id, title: `Added "${entry.title}" to the Voxly player` }).catch(() => {});
    setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(() => {}), 2500);
  } catch (e) {
    badgeUnreadable(tab.id, "Voxly can't add this page");
  }
}

async function broadcastQueue() {
  const items = queue.summarise(await queue.list());
  for (const port of clients) post(port, { type: 'queue', items });
}

// Flash '!' on the toolbar icon. This is the only feedback channel we have when there is no
// reader on screen to put a message in.
function badgeUnreadable(tabId, title = "Voxly can't read this page") {
  if (tabId == null) return;
  chrome.action.setBadgeText({ tabId, text: '!' });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#8A5E12' }).catch(() => {});
  chrome.action.setTitle({ tabId, title });
  setTimeout(() => chrome.action.setBadgeText({ tabId, text: '' }), 3000);
}

// The reader ran but found nothing worth reading. It has no UI up at that point, so it asks us
// to badge the icon rather than interrupting the page with a dialog.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'voxly:unreadable') badgeUnreadable(sender.tab?.id, 'Voxly found no text to read on this page');
  // The reader's hint cannot call sidePanel.open itself — a content script has no such API — so
  // it asks us, still inside the click that dismissed the hint.
  else if (msg?.type === 'voxly:open-panel' && sender.tab?.windowId != null) {
    chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'voxly-reader' && port.name !== 'voxly-panel') return;
  clients.add(port);
  port.onMessage.addListener((msg) => handle(msg, port));
  port.onDisconnect.addListener(() => clientGone(port));
});

/**
 * A client went away. Keep reading if something is still listening, or if the person asked us to
 * carry on when they leave the page — that is the whole point of background listening. Otherwise
 * tear the session down, as it always did.
 */
function clientGone(port) {
  clients.delete(port);
  if (!session) return;
  const playing = session.state === 'playing' || session.state === 'buffering';
  if (clients.size === 0 && !(playing && session.background)) endSession();
}

/** A page is about to read: it owns the document, replacing whatever was being read before. */
function adopt(msg, port) {
  const tabId = port.sender?.tab?.id ?? null;
  if (!session || session.tabId !== tabId) {
    for (const e of Object.values(engines)) e.stop();
    if (session) markTab(session, 'idle');
  }
  session = {
    sentences: msg.sentences || session?.sentences || [],
    blockStarts: msg.blockStarts || session?.blockStarts || [],
    index: msg.index ?? 0,
    state: 'idle',
    engine: null,
    title: msg.title || session?.title || '',
    // Present for a content script and for the file reader, which is an extension page open in a
    // tab; absent only if a connection ever arrives from somewhere tabless.
    tabId,
    background: false,
    // Carried across a reconnect for the same tab, so resuming does not re-apply the favourite
    // over a voice chosen mid-session.
    voiceSet: session && session.tabId === tabId ? !!session.voiceSet : false
  };
}

async function handle(msg, port) {
  // Only a client holding a document may replace what is being read.
  if ((msg.type === 'play' || msg.type === 'load') && msg.sentences) adopt(msg, port);
  const SESSIONLESS = ['hello', 'ping', 'preview', 'queue', 'queue-remove', 'queue-clear', 'queue-play'];
  if (!session && !SESSIONLESS.includes(msg.type)) return;

  switch (msg.type) {
    case 'ping': break; // heartbeat from a client; receiving it keeps this worker alive
    case 'hello': {
      const [settings, voices] = await Promise.all([getSettings(), chrome.tts.getVoices()]);
      if (session && msg.lang) session.lang = msg.lang;
      post(port, {
        type: 'init',
        settings,
        systemVoices: rankVoices(voices, msg.lang),
        neuralVoices: NEURAL_VOICES,
        pageLanguage: msg.lang ? { tag: langBase(msg.lang), name: langName(msg.lang) } : null,
        snapshot: snapshot(),
        queue: queue.summarise(await queue.list())
      });
      break;
    }
    case 'load': // reconnected while paused: remember the article without starting playback
      session.index = msg.index ?? session.index;
      session.state = 'paused';
      break;
    case 'play':
      if (msg.blockStarts) session.blockStarts = msg.blockStarts;
      await play(msg.index ?? session.index);
      break;
    case 'extend': // the document is still being extracted and just got longer
      session.sentences = msg.sentences;
      if (msg.blockStarts) session.blockStarts = msg.blockStarts;
      if (session.state === 'playing' || session.state === 'buffering') {
        session.engine?.extend?.(session.sentences, session.blockStarts);
      }
      break;
    case 'pause': session.engine?.pause(); break;
    case 'resume': session.engine?.resume(() => play(session.index)); break;
    case 'settings': {
      const next = { ...(await getSettings()), ...msg.patch };
      await chrome.storage.sync.set(next);
      emit('settings', { settings: next });
      if (session.state !== 'playing' && session.state !== 'buffering') break;
      // A speed change alone never restarts the natural voice: it keeps playing what it has and
      // re-generates in the background. Anything else (voice, engine) has to start over.
      const patched = Object.keys(msg.patch);
      const rateOnly = patched.length === 1 && patched[0] === 'rate';
      if (rateOnly && session.engine?.rate) session.engine.rate(next.rate);
      else await play(session.index);
      break;
    }
    case 'preview': await preview(msg.voice); break;
    case 'queue': await broadcastQueue(); break;
    case 'queue-remove': await queue.remove(msg.id); await broadcastQueue(); break;
    case 'queue-clear': await queue.clear(); await broadcastQueue(); break;
    case 'queue-play': {
      const item = await queue.get(msg.id);
      if (!item) { await broadcastQueue(); break; }
      // Playing from the queue makes the panel the document's owner: there is no page involved.
      adopt({ title: item.title, sentences: item.sentences, blockStarts: item.blockStarts, index: 0 }, port);
      await play(0);
      break;
    }
    case 'close': clientGone(port); break;  // this client is leaving, not necessarily the session
    case 'stop': endSession(); break;       // the panel's stop button: really stop
  }
}

// Best voices first: the page's language, then Apple's Premium/Enhanced and other natural-sounding
// voices. `match` says whether a voice speaks the page's language, so the reader can group the
// list — which is what makes Voxly usable at all on a page Kokoro cannot read.
function rankVoices(voices, lang = navigator.language) {
  const base = langBase(lang);
  const quality = (n) => (/premium/i.test(n) ? 3 : /enhanced|natural|neural/i.test(n) ? 2 : /^google/i.test(n) ? 1 : 0);
  return voices.filter((v) => v.voiceName)
    .map((v) => {
      const match = langBase(v.lang) === base;
      return {
        id: v.voiceName,
        label: v.voiceName + (v.remote ? ' (online)' : ''),
        lang: v.lang || '',
        match,
        score: (match ? 10 : 0) + quality(v.voiceName)
      };
    })
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .map(({ score, ...v }) => v);
}

const langBase = (tag) => String(tag || 'en').slice(0, 2).toLowerCase();

/** The language's own name, for telling someone which voices they are looking at. */
function langName(tag) {
  const base = langBase(tag);
  try { return new Intl.DisplayNames([navigator.language], { type: 'language' }).of(base) || base; }
  catch { return base; }
}

const SAMPLE = 'This is how this voice sounds reading an article aloud.';

/**
 * Speak one sentence so a voice can be heard before it is chosen. A Kokoro id goes to the
 * offscreen player; anything else is one of the computer's own voices and chrome.tts can say it
 * directly. Never while reading — the reader disables the button, and this refuses anyway.
 */
async function preview(voice) {
  if (session && (session.state === 'playing' || session.state === 'buffering')) return;
  const settings = await getSettings();
  const rate = Number(settings.rate) || 1;
  if (NEURAL_VOICES.some((v) => v.id === voice)) {
    await engines.neural.preview(SAMPLE, voice, rate);
  } else {
    chrome.tts.stop();
    chrome.tts.speak(SAMPLE, voice ? { voiceName: voice, rate } : { rate });
  }
}

/**
 * Which engine reads this. The hybrid engine is the default for the natural voice: it starts in
 * the system voice and changes over when the natural one is ready, which on a slow machine is the
 * difference between speaking at once and waiting the better part of a minute. Turning off
 * `handoff` goes straight to the natural voice and waits for it.
 */
function pickEngine(settings) {
  if (!settings.natural) return engines.system;
  return settings.handoff ? engines.hybrid : engines.neural;
}

async function play(index) {
  let settings = await getSettings();
  // A favourite is the voice a *new* document starts on. Applied once, so changing voice while
  // reading still works and still lasts the session — it just does not quietly become the
  // default the way it used to.
  if (!session.voiceSet) {
    session.voiceSet = true;
    const patch = favouritePatch(settings);
    if (patch) {
      settings = { ...settings, ...patch };
      await chrome.storage.sync.set(settings);
      emit('settings', { settings });
    }
  }
  // Remembered on the session so that a disconnect later knows whether to keep going.
  session.background = !!settings.background;
  const engine = pickEngine(settings);
  for (const e of Object.values(engines)) if (e !== engine) e.stop();
  session.engine = engine;
  session.index = Math.max(0, Math.min(index, session.sentences.length - 1));
  emit('sentence', { index: session.index });
  if (settings.natural && session.lang && langBase(session.lang) !== 'en' && !session.toldAboutLanguage) {
    session.toldAboutLanguage = true;
    emit('hint', {
      text: `The natural voice speaks English only, so this ${langName(session.lang)} page will sound wrong. Your computer's ${langName(session.lang)} voices are listed first.`,
      action: 'Use a system voice',
      actionId: 'natural-off'
    });
  }
  if (session.background && !hasPanel() && !session.toldAboutPanel) {
    session.toldAboutPanel = true;
    emit('hint', {
      text: 'Voxly will keep reading if you leave this page. Open the player to control it from anywhere.',
      action: 'Open the player',
      actionId: 'panel'
    });
  }
  await engine.start(session.sentences, session.index, settings, { blockStarts: session.blockStarts });
}

function endSession() {
  if (!session) return;
  markTab(session, 'idle');
  for (const e of Object.values(engines)) e.stop();
  session = null;
  for (const port of clients) post(port, { type: 'state', state: 'idle' });
}
