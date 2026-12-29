export { AUDIO_EXT, ICON_BELL, ICON_BELL_OFF, ICON_FILE, ICON_SEARCH, ICON_SPEAK, ICON_STOP, IMAGE_EXT, SVG_, VIDEO_EXT };

// Иконки интерфейса — только линейные SVG в тон набору композера (правка
// владельца: «ни одного эмодзи в роли UI-иконки»). Эмодзи остаётся лишь в ТЕКСТЕ
// сообщений («🎤 [voice] …» — паритет с telegram), это контент, а не иконка.
const SVG_ = (d, extra) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
const ICON_SPEAK = SVG_('<path d="M4 9.5h3L11 6v12l-4-3.5H4z"/><path d="M14.5 9.5a3.5 3.5 0 0 1 0 5"/><path d="M17 7a7 7 0 0 1 0 10"/>');
const ICON_STOP = SVG_('<rect x="6.5" y="6.5" width="11" height="11" rx="2.5"/>');
const ICON_FILE = SVG_('<path d="M13.5 3.5H7a1.5 1.5 0 0 0-1.5 1.5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5z"/><path d="M13.5 3.5v5h5"/>');
const ICON_SEARCH = SVG_('<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5L20 20"/>');
const ICON_BELL = SVG_('<path d="M18 8.5a6 6 0 1 0-12 0c0 6-2.5 7.5-2.5 7.5h17S18 14.5 18 8.5z"/><path d="M13.7 20a2 2 0 0 1-3.4 0"/>');
const ICON_BELL_OFF = SVG_('<path d="M13.7 20a2 2 0 0 1-3.4 0"/><path d="M18 8.5a6 6 0 0 0-9.3-5"/><path d="M5.3 6.3A6 6 0 0 0 6 8.5c0 6-2.5 7.5-2.5 7.5h12.2"/><path d="M3 3l18 18"/>');

const IMAGE_EXT = new Set(['png','jpg','jpeg','gif','webp','avif']);
const AUDIO_EXT = new Set(['ogg','oga','opus','mp3','m4a','wav','aac','flac']);
const VIDEO_EXT = new Set(['mp4','webm','mov','m4v']);
