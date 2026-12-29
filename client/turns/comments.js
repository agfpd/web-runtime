import { esc, renderMarkdown } from '../dialog/markdown.mjs';
export { renderCommentHtml };

function renderCommentHtml(s, i, tkey) {
  if(!s.text?.trim())return '';
  return '<div class="tcomment md'+(s.phase==='final_answer'?' turn-answer':'')+'" data-turn="'+esc(tkey)+'" data-step="'+i+'">'+
    renderMarkdown(s.text)+(s.textTruncated?' …':'')+'</div>';
}
