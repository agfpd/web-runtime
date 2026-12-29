export { quoteExcerpt, receiptDraft, replyParts, composeReply };

// The draft preview and the wire use the same excerpt. Keep literal code,
// but don't reproduce transport delimiters or invisible line/direction
// controls which could put a forged instruction outside the quotation.
function quoteExcerpt(text){
  const lines=text.replace(/\r\n?|[\u0085\u2028\u2029]/g,'\n');
  let start=0,end=lines.length;
  while(lines[start]==='\n')start++;
  while(end>start&&lines[end-1]==='\n')end--;
  return lines.slice(start,end)
    .replace(/<(?=\/?(?:iap|msg|attachments?|message)\b|!\[CDATA\[)/gi,'‹')
    .replace(/\]\]>/g,']]›').replace(/\[(?=iapeer\b)/gi,'⟦')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
      c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}
const quoteHeading='Цитата из чата:\n',replyHeading='\n\nОтвет:\n';
function composeReply(text,quote){
  return quote?quoteHeading+'> '+quoteExcerpt(quote).replaceAll('\n','\n> ')+replyHeading+text:text;
}

// Reopen only the exact shape we wrote, never search for commands inside.
// Every line of the excerpt is marked, even blank lines and "Ответ:".
function replyParts(message){
  if(typeof message!=='string'||!message.startsWith(quoteHeading))return;
  const at=message.indexOf(replyHeading,quoteHeading.length);
  if(at<0)return;
  const lines=message.slice(quoteHeading.length,at).split('\n');
  if(!lines.every(line=>line.startsWith('> ')))return;
  const quote=lines.map(line=>line.slice(2)).join('\n');
  if(!quote.trim()||quoteExcerpt(quote)!==quote)return;
  return {quote,text:message.slice(at+replyHeading.length)};
}
function receiptDraft({quoted,text}){
  // A hand-typed lookalike is still the owner's literal draft, not a
  // detachable quote that could expose a leading slash in the answer.
  return (quoted===true&&replyParts(text))||{text,quote:''};
}
