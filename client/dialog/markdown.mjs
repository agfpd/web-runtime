export { esc, IAP_STAMP, mdLiteral, renderMarkdown };
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// BEGIN DIALOG MARKDOWN
const IAP_STAMP='<span class="mode-iap" title="Отправлено через IAP">IAP</span>';
// Chromium drops a trailing LF from a manual selection unless there is a
// last line box. A zero-width box preserves it without adding characters.
function mdLiteral(text){
  return esc(text)+(String(text).endsWith('\n')?'<span class="md-eol" aria-hidden="true"></span>':'');
}
// Keep the renderer pure: it also builds detached pages and old turn comments.
// The source never supplies a tag, attribute name or CSS value. Inline tokens
// are escaped once; don't run emphasis substitutions over a generated href.
const MD_URL = /^(?:https?:\/\/|mailto:)/i;
function mdInline(line){
  const safe=[];
  const save=html=>'\0'+(safe.push(html)-1)+'\0';
  const restore=text=>text.replace(/\0(\d+)\0/g,(_,n)=>safe[n]);
  const style=text=>restore(esc(text)
    .replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')
    .replace(/(^|[^\p{L}\p{N}_])__([^_]+)__(?![\p{L}\p{N}_])/gu,'$1<strong>$2</strong>')
    .replace(/(^|[^\w*])\*([^*]+)\*(?![\w*])/g,'$1<em>$2</em>')
    .replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?![\p{L}\p{N}_])/gu,'$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g,'<del>$1</del>'));
  let text=line.replace(/\\([\\`*_|~[\]])|(`{1,3})([^`]+)\2/g,
    (_,literal,mark,code)=>save(literal?esc(literal):'<code>'+esc(code)+'</code>'));
  const link=(url,label)=>{
    if(!MD_URL.test(url)||/[\x00-\x20<>"`\\\u202a-\u202e\u2066-\u2069]/.test(url))return;
    try{
      const u=new URL(url);
      if(u.username||u.password)return;
    }catch{return}
    return save('<a href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+label+'</a>');
  };
  // Only explicit web/email destinations. Images remain links, never loads.
  text=text.replace(/\[([^[\]]+)\]\(((?:https?:\/\/|mailto:)(?:[^()\s\0<>]|\([^()\s\0<>]*\))+)\)|<((?:https?:\/\/|mailto:)[^\s\0<>]+)>/gi,
    (all,label,url,auto)=>link(url||auto,auto?esc(auto):style(label))||all);
  text=text.replace(/(^|[\s(])((?:https?:\/\/|mailto:)(?:[^()\s\0<>"'\\]|\([^()\s\0<>]*\))+)/gi,
    (all,prefix,raw,index)=>{
      if(prefix==='('&&text[index-1]===']')return all;
      let end=raw.length;
      while(end&&'.,;:!?]»'.includes(raw[end-1]))end--;
      const url=raw.slice(0,end);
      const tag=link(url,esc(url));
      return tag?prefix+tag+raw.slice(url.length):all;
    });
  return style(text);
}

function mdCells(line){
  // Do not split the pipe in a code span or an escaped table delimiter.
  const cells=[];
  let start=0;
  for(const m of line.matchAll(/\\.|`[^`]*`|\|/g)){
    if(m[0]!=='|')continue;
    if(start||line.slice(0,m.index).trim())cells.push(line.slice(start,m.index).trim());
    start=m.index+1;
  }
  if(line.slice(start).trim())cells.push(line.slice(start).trim());
  return cells;
}
function mdBlocks(lines,depth=0){
  const out=[];
  let paragraph=[];
  function flush(){
    if(!paragraph.length)return;
    const body=paragraph.map(mdInline).join('<br>');
    out.push(depth&&!out.length?body:'<p>'+body+'</p>');
    paragraph=[];
  }
  const marker=/^([ \t]*)([-*+•]|\d{1,9}[.)])([ \t]+)(.*)$/;
  let i=0;
  while(i<lines.length){
    const line=lines[i++],next=lines[i];
    if(!line.trim()){flush();continue}
    const fence=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(fence&&(fence[1][0]==='~'||!fence[2].includes('`'))){
      flush();
      const code=[];
      while(i<lines.length){
        const raw=lines[i++],end=/^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
        if(end&&end[1].startsWith(fence[1]))break;
        code.push(raw);
      }
      const lang=fence[2].trim().split(/\s/,1)[0];
      out.push('<div class="md-code"><div class="md-toolbar"><span>'+
        (/^[a-z0-9_+#.-]{1,24}$/i.test(lang)?esc(lang):'Код')+'</span>'+
        '<button type="button" class="md-copy" aria-label="Копировать код"><span aria-live="polite">Копировать</span></button></div>'+
        '<pre class="cb"><code>'+mdLiteral(code.join('\n'))+'</code></pre></div>');
      continue;
    }
    if(line.includes('|')&&next?.includes('|')&&/^[-|: \t]+$/.test(next)){
      const names=mdCells(line),rule=mdCells(next);
      if(names.length&&names.length<=32&&names.length===rule.length&&rule.every(s=>/^:?-+:?$/.test(s))){
        flush();i++;
        const align=rule.map(s=>s.endsWith(':')?(s.startsWith(':')?' class="md-center"':' class="md-right"'):'');
        const row=(tag,cells)=>'<tr>'+align.map((a,k)=>'<'+tag+a+(tag==='th'?' scope="col"':'')+'>'+
          mdInline(cells[k]||'')+'</'+tag+'>').join('')+'</tr>';
        out.push('<div class="md-grid" role="region" aria-label="Таблица" tabindex="0"><table><thead>'+row('th',names)+'</thead><tbody>');
        while(i<lines.length&&lines[i].includes('|')&&!/^ {0,3}(`{3}|~{3})/.test(lines[i]))
          out.push(row('td',mdCells(lines[i++])));
        out.push('</tbody></table></div>');
        continue;
      }
    }
    const h=/^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if(h){
      flush();
      const tag='h'+h[1].length;
      out.push('<'+tag+' class="mdh">'+mdInline(h[2])+'</'+tag+'>');continue;
    }
    if(/^ {0,3}(?:-{3,}|_{3,}|\*{3,})\s*$/.test(line)){flush();out.push('<hr>');continue}
    if(depth<6&&/^ {0,3}>/.test(line)){
      flush();
      const quote=[];
      i--;
      while(i<lines.length&&/^ {0,3}>/.test(lines[i]))quote.push(lines[i++].replace(/^ {0,3}> ?/,''));
      out.push('<blockquote>'+mdBlocks(quote,depth+1)+'</blockquote>');continue;
    }
    const first=depth<6&&marker.exec(line);
    if(first){
      flush();
      const indent=first[1].length,start=parseInt(first[2],10),tag=Number.isNaN(start)?'ul':'ol';
      out.push(tag==='ol'&&start!==1?'<ol start="'+start+'">':'<'+tag+'>');
      i--;
      while(i<lines.length){
        const item=marker.exec(lines[i]);
        if(!item||item[1].length!==indent||(/^\d/.test(item[2])?'ol':'ul')!==tag)break;
        i++;
        const body=[item[4]],width=item[0].length-item[4].length;
        while(i<lines.length){
          const spaces=lines[i].search(/\S/);
          if(spaces>=0&&spaces<=indent)break;
          body.push(lines[i++].slice(Math.min(width,spaces<0?0:spaces)));
        }
        out.push('<li>'+mdBlocks(body,depth+1)+'</li>');
      }
      out.push('</'+tag+'>');continue;
    }
    paragraph.push(line);
  }
  flush();return out.join('');
}
function renderMarkdown(src){
  return mdBlocks(String(src??'').replace(/\0/g,'\ufffd').replace(/\r\n?/g,'\n').split('\n'));
}
// END MARKDOWN RENDERER
