// macOS: swift tests/push-navigation.swift [package-root] [--before | --pairs | --windows]
// System WKWebView's UI-process Back may skip entries that history.back()
// visits. Require the native destination without injecting a touch event.
// This tests the system history policy, not the iPhone compositor.
import AppKit
import Foundation
import WebKit

let args = CommandLine.arguments.dropFirst()
let before = args.contains("--before")
let root = args.first { !$0.hasPrefix("--") } ?? "."
let html = try String(contentsOfFile: root + "/src/client.html", encoding: .utf8)
_ = NSApplication.shared

final class Lab: NSObject, WKURLSchemeHandler, WKScriptMessageHandler {
    var trace: [String] = []
    var failed: Bool { trace.contains { $0.hasPrefix("FAIL") } }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let redirect = "<meta name=referrer content=no-referrer><script>location.replace('webtest://lab/')</script>"
        let other = task.request.url?.path == "/redirect" ? redirect : "<p>Outside the app</p>"
        let data = Data((task.request.url?.host == "lab" ? html : other).utf8)
        task.didReceive(URLResponse(url: task.request.url!, mimeType: "text/html",
                                    expectedContentLength: data.count, textEncodingName: "utf-8"))
        task.didReceive(data)
        task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        trace.append(String(describing: message.body))
    }
}

func spin(_ seconds: Double, until condition: () -> Bool = { false }) {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end && !condition() {
        RunLoop.current.run(until: Date().addingTimeInterval(0.02))
    }
}

func trial(_ mode: String) -> Bool {
    let outside = ["tab","outside","replace"].contains(mode)
    let spent = mode.hasPrefix("spent")
    let paired = mode.hasPrefix("pair-")
    let browser = mode.hasPrefix("window-")
    let previous = mode == "window-previous"
    let duplicate = mode.hasSuffix("-duplicate")
    let lab = Lab()
    let config = WKWebViewConfiguration()
    if #available(macOS 14, *) { config.preferences.inactiveSchedulingPolicy = .none }
    config.websiteDataStore = .nonPersistent()
    config.setURLSchemeHandler(lab, forURLScheme: "webtest")
    config.userContentController.add(lab, name: "note")
    // Run from the document itself. Evaluating JS from the host can confer
    // user activation and make the negative control incorrectly pass.
    let script = """
    if (location.protocol==='webtest:'&&location.host==='lab') {
      const mode='\(mode)'
      const spent=\(spent)
      const paired=\(paired)
      const browser=\(browser)
      const duplicate=\(duplicate)
      const expectedDepth=mode==='first'?2:\(before || browser ? 3 : 4)
      const say=s=>webkit.messageHandlers.note.postMessage(s)
      const check=(ok,why)=>{if(!ok){say('FAIL '+why);throw Error(why)}}
      addEventListener('error',e=>say('FAIL '+e.message))
      addEventListener('unhandledrejection',e=>say('FAIL '+e.reason))
      Object.defineProperty(document,'hidden',{value:false})
      // A headless view can suspend animation frames even while timers run.
      window.requestAnimationFrame=fn=>setTimeout(()=>fn(performance.now()),16)
      window.cancelAnimationFrame=clearTimeout
      Object.defineProperty(navigator,'standalone',{value:mode!=='tab'&&!browser})
      Object.defineProperty(navigator,'maxTouchPoints',{value:5})
      if(mode.startsWith('window-legacy'))Object.defineProperty(window,'navigation',{value:undefined})
      Object.defineProperty(navigator,'serviceWorker',{value:new EventTarget()})
      window.EventSource=class extends EventTarget{close(){}}
      window.gateReady=window.gateContinuity=true
      const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
      const report={index:0,name:'report.txt',token:'c'.repeat(64)}
      let resolves=0, backs=0
      const resolved=new Set()
      const back=history.back
      history.back=function(){backs++;return back.call(this)}
      addEventListener('pagehide',()=>say('LEFT DOCUMENT'))
      window.fetch=async(path,init)=>{
        const route=new URL(path,location.href).pathname
        if(route==='/api/gate-push/resolve'){
          resolves++
          if(spent)check(resolves===1,'replayed locator')
          if(mode==='expired')return Response.json({},{status:404})
          const locator=JSON.parse(init.body).route
          if(paired)check(!resolved.has(locator),'duplicate resolve')
          resolved.add(locator)
          const second=locator==='b'.repeat(32)
          say(second?'resolve:B':'resolve:A')
          return Response.json({peer:second?'gamma':'beta',id:second?112:12})
        }
        if(mode==='document'&&route==='/api/owner-file/beta/12/0/'+report.token){
          const headers=new Headers(init.headers)
          check(headers.get('X-Owner')==='1'&&headers.get('X-Session-Family')===sessionFamily,'wrong file scope')
          const bytes=new TextEncoder().encode('# Report\\n\\n**Проверка**')
          return new Response(bytes,{headers:{'Content-Type':'application/octet-stream',
            'Content-Disposition':'attachment; filename="attachment.bin"','Content-Length':String(bytes.length)}})
        }
        const peer=new URL(path,location.href).searchParams.get('peer')
        const messages=Array.from({length:peer?42:0},(_,i)=>({
          peer,dir:'in',id:(peer==='gamma'?101:1)+i,ts:new Date((i+1)*60000).toISOString(),text:'Message '+i
        }))
        if(mode==='document'&&peer==='beta')messages[11].files=[report]
        const rows={
          '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1',gatePush:true,
            ownerFeatures:mode==='document'?{files:1}:undefined},
          '/api/fleet/snapshot':{peers:['beta','gamma',
            ...Array.from({length:30},(_,i)=>'bot'+i)].map(personality=>({personality,intelligence:'artificial',runtimes:[]}))},
          '/api/messages':{messages,sessionStarts:[],hasOlder:false},
          '/api/turns':{turns:[],hasOlder:false}
        }
        return Response.json(rows[route]||{})
      }
      function notify(letter='b'){
        let ack=false
        if(paired)say('WORKER '+letter)
        const event=new Event('message')
        Object.assign(event,{origin:location.origin,ports:[{postMessage:r=>{ack=r.ok===true}}],
          source:{scriptURL:new URL('/gate-sw.js',location.origin).href},
          data:{type:'gate-reply',route:letter.repeat(32)}})
        navigator.serviceWorker.dispatchEvent(event)
        if(paired)check(ack,'missing worker ACK')
        dispatchEvent(new Event('focus'))
      }
      // A native launch need not fire a cancelable navigate event. Wait
      // for that specific incoming hash, not for an assumed history.back().
      function launch(letter){
        return new Promise(done=>{
          function arrived(e){
            if(!e.isTrusted||new URL(e.newURL).hash!=='#reply='+letter.repeat(32))return
            removeEventListener('hashchange',arrived)
            done()
          }
          addEventListener('hashchange',arrived)
          say('LAUNCH '+letter)
        })
      }
      async function waitFor(ready){
        while(!ready())await new Promise(resolve=>setTimeout(resolve,25))
      }
      addEventListener('load',async()=>{
        const owner=history.state.consolePage
        const list=async()=>{
          await waitFor(()=>!level&&!goingBack&&!selectedPeer&&!document.body.inert&&$('peers').clientHeight)
          check(!$('sidebar').inert&&!document.body.classList.contains('chatting'),'list hidden')
          check(history.state.level===0&&history.state.consolePage===owner,'wrong list')
          if(mode==='warm'||mode==='window-warm')check(Math.abs($('peers').scrollTop-391)<2,'lost directory scroll')
          say('LIST')
        }
        const rootBack=async()=>{
          const scroll=$('peers').scrollTop,depth=history.length
          const landed=new Promise(done=>{
            // A host callback would grant activation before the worker
            // handoff. In that trial observe the directory child itself.
            if(mode==='pair-spent')document.querySelector('iframe').addEventListener('load',
              ()=>requestAnimationFrame(done),{once:true})
            else addEventListener('checked-root',done,{once:true})
          })
          say('ROOT BACK')
          await landed
          await list()
          check(history.length===depth&&$('peers').scrollTop===scroll,'root moved or grew')
        }
        if(['manual','expired','reload'].includes(mode)){
          await waitFor(()=>$('peers').scrollHeight>1000&&!window.gatePendingReply())
          if(mode==='reload'&&performance.getEntriesByType('navigation')[0].type==='navigate'){
            say('RELOAD')
            return
          }
          $('peers').scrollTop=391
          if(mode!=='expired'){
            say('OPEN beta')
            await waitFor(()=>level===1&&selectedPeer==='beta')
            say('BACK')
            await list()
          }
          await rootBack()
          say('OPEN gamma')
          await waitFor(()=>level===1&&selectedPeer==='gamma')
          say('BACK')
          await list()
          if(mode==='manual'){
            // Only a new selection can reuse that directory position.
            for(const name of ['beta','gamma']){
              await rootBack()
              say('OPEN '+name)
              await waitFor(()=>level===1&&selectedPeer===name)
              check(history.length===expectedDepth,'manual stack grew or lost its directory')
              say('BACK')
              await list()
            }
          }
          check(resolves===Number(mode==='expired')&&!backs,'unexpected resolve or Back')
          say('DONE')
          return
        }
        const target=async peer=>{
          const id=peer==='gamma'?112:12
          await waitFor(()=>selectedPeer===peer&&chatLog.querySelector('.push-target')?.dataset.row===String(id))
          const row=chatLog.querySelector('.push-target').getBoundingClientRect()
          check(row.top>0&&row.bottom<innerHeight,'target offscreen')
          check(!navigator.userActivation?.hasBeenActive,'unexpected activation')
          check(owner&&history.state.consolePage===owner&&level===1&&!location.hash,'wrong chat')
          // After spending a directory step WK can still count its Forward
          // entries. Check the actual destinations rather than that count.
          if(!spent)check(history.length===expectedDepth,'extra or missing entry')
          say('TARGET '+id)
        }
        let peer='beta'
        if(paired){
          await waitFor(()=>$('peers').scrollHeight>1000)
          if(mode==='pair-spent')await rootBack()
          if(mode==='pair-external')await launch('a')
          else notify('a')
        }
        if(spent||\(outside)){
          await waitFor(()=>$('peers').scrollHeight>1000)
          await list()
          check(!document.referrer&&!navigator.userActivation?.hasBeenActive,'not a clean launch')
          if(!spent){say('LEAVE');return}
          // The host consumes the directory step and launches the next
          // notification. No evaluateJavaScript between those operations.
          peer='gamma'
          say('SPEND AND LAUNCH')
        }
        if(browser)check(!navigator.standalone&&!matchMedia('(display-mode: standalone)').matches&&
          /iPhone/.test(navigator.userAgent),'wrong window profile')
        if(duplicate){
          await waitFor(()=>$('peers').scrollHeight>1000)
          notify('a')
        }
        if(mode==='window-hash'||mode==='window-external'){
          await waitFor(()=>$('peers').scrollHeight>1000)
          if(mode==='window-external')await launch('a')
          else location.hash='reply='+'a'.repeat(32)
        }
        if(mode==='warm'||mode==='window-warm'){
          await waitFor(()=>$('peers').scrollHeight>1000)
          $('peers').scrollTop=391
          peer='gamma'
          notify()
        }
        await target(peer)
        if(mode==='pair-manual'||mode==='pair-photo'){
          say('BACK')
          await list()
          peer='gamma'
          say('OPEN '+peer)
          await waitFor(()=>level===1&&selectedPeer===peer&&chatLog.dataset.peer===peer&&
            chatLog.scrollHeight>chatLog.clientHeight+200)
        }else if(mode==='pair-newer'){
          peer='gamma'
          notify('b')
          await target(peer)
        }
        if(mode==='external'){
          // Unlike location.hash, an external launch may not dispatch a
          // cancelable navigate. Repeat to catch a stale Forward entry.
          for(const c of ['b','c']){
            say('BACK')
            await list()
            say('LAUNCH '+c)
            peer=c==='b'?'gamma':'beta'
            await target(peer)
          }
        }
        if(['repeat','again','hash'].includes(mode)){
          if(mode!=='repeat'){say('BACK');await list()}
          peer='gamma'
          if(mode==='hash')location.hash='reply='+'b'.repeat(32)
          else notify()
          await target(peer)
        }
        $('input').value='unsent'
        $('input').dispatchEvent(new Event('input',{bubbles:true}))
        const reading=chatLog.scrollTop
        if(browser)check(reading>0,'missing reading position')
        if(duplicate){
          await launch('a')
          await new Promise(done=>setTimeout(done,200))
          check(selectedPeer===peer&&!goingBack&&resolves===1,'duplicate moved or reopened the chat')
        }
        const photo=mode==='pair-photo'
        if(paired){
          $('input').setSelectionRange(1,4)
          // Let the initial composer layout and tail alignment finish
          // before setting the user's reading position. The timer-based
          // requestAnimationFrame shim alone cannot observe that pass.
          await new Promise(done=>{
            const layout=new ResizeObserver(()=>{layout.disconnect();done()})
            layout.observe($('composerWrap'))
          })
          chatLog.scrollTop=173
          await new Promise(requestAnimationFrame)
          check(Math.abs(chatLog.scrollTop-173)<2,'missing reading position')
        }
        if(spent||paired){
          const scroll=chatLog.scrollTop
          if(spent||photo){
            say('VIEWER')
            await waitFor(()=>level===2&&$('viewer').open&&$('viewerPhoto').naturalWidth===32)
          }
          if(paired){
            if(mode==='pair-external')notify('a')
            else await launch('a')
            await new Promise(done=>setTimeout(done,200))
            check(!location.hash&&!goingBack&&!window.gatePendingReply(),'unsettled duplicate')
            check(selectedPeer===peer&&chatLog.dataset.peer===peer&&$('input').value==='unsent'&&
              $('input').selectionStart===1&&$('input').selectionEnd===4&&Math.abs(chatLog.scrollTop-scroll)<2,
              'duplicate changed chat, draft, selection or position')
            check(level===(photo?2:1)&&$('viewer').open===photo&&(!photo||$('viewerPhoto').naturalWidth===32),
              'duplicate changed screen')
          }
          if(spent||photo){
            say(mode==='spent-close'?'CLOSE VIEWER':'BACK')
            await waitFor(()=>level===1&&!$('viewer').open&&!goingBack)
            check(history.state?.consolePage===owner&&history.state.level===1&&
              selectedPeer===peer&&$('chat').clientHeight&&$('input').value==='unsent'&&
              Math.abs(chatLog.scrollTop-scroll)<2,'viewer lost chat, draft or position')
            if(photo)say('CHAT '+peer)
          }
        }
        if(mode==='dialog'){
          say('DIALOG')
          await waitFor(()=>level===2&&$('settings').open)
          say('BACK')
          await waitFor(()=>level===1&&!$('settings').open)
          check(selectedPeer===peer,'dialog lost chat')
        }
        if(mode==='document'){
          const top=chatLog.scrollTop
          check(top>0&&chatLog.querySelector('.push-target .bound-file'),'missing scrolled attachment')
          say('DOCUMENT')
          await waitFor(()=>level===2&&$('docViewer').open&&
            document.querySelector('#docContent.md strong')?.textContent==='Проверка')
          check($('docClose').getClientRects().length&&history.length===expectedDepth+1,'wrong reader screen')
          say('BACK')
          await waitFor(()=>level===1&&!$('docViewer').open&&!goingBack)
          check(history.state.consolePage===owner&&history.state.level===1&&selectedPeer===peer,'reader lost chat')
          check($('input').value==='unsent'&&Math.abs(chatLog.scrollTop-top)<2,'reader lost draft or position')
        }
        if(mode==='lock'){
          document.body.inert=true
          dispatchEvent(new Event('gate-suspend'))
        }
        const button=mode==='button'||mode==='window-button'
        if(button)$('back').click()
        else say('BACK')
        if(mode==='lock'){
          await waitFor(()=>level===0)
          check(selectedPeer===peer&&document.body.inert,'restored while locked')
          document.body.inert=false
          dispatchEvent(new Event('gate-resume'))
        }
        await list()
        if(mode==='race'){
          await rootBack()
          // A new worker message supersedes a choice waiting for the
          // child load. Its retry must NOT cancel the next real choice.
          $('peers').querySelector('[data-peer=beta]').click()
          notify()
          await waitFor(()=>level===1&&selectedPeer==='gamma'&&!window.gatePendingReply())
          check(resolves===2&&history.length===expectedDepth,'handoff during refill')
          say('BACK')
          await list()
          await rootBack()
          for(const name of ['gamma','beta'])$('peers').querySelector('[data-peer='+name+']').click()
          notify()
          await waitFor(()=>level===1&&selectedPeer==='beta')
          check($('input').value==='unsent'&&resolves===2&&history.length===expectedDepth,'stale choice won')
          say('BACK')
          await list()
          await rootBack()
          say('DONE')
          return
        }
        if(mode==='forward'||mode==='external'){
          say('FORWARD')
          await waitFor(()=>selectedPeer===peer&&level===1)
          check($('input').value==='unsent','lost draft on Forward')
          say('BACK')
          await list()
        }
        if(['external','cold','warm','again','document'].includes(mode))await rootBack()
        const unwind=paired&&mode!=='pair-external'||duplicate
        check(backs===Number(unwind||button||mode==='spent-close'),'unexpected scripted traversal')
        say('OPEN '+peer)
        await waitFor(()=>selectedPeer===peer&&level===1&&$('chat').clientHeight)
        check($('input').value==='unsent','lost draft on re-entry')
        if(browser){
          await new Promise(requestAnimationFrame)
          check(Math.abs(chatLog.scrollTop-reading)<2,'lost reading position on re-entry')
        }
        say('BACK')
        await list()
        check(resolves===(mode==='external'?3:['again','repeat','hash','pair-newer'].includes(mode)?2:1),'extra resolve')
        say(mode==='window-previous'?'LEAVE':'DONE')
      })
    }
    """
    config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 402, height: 874), configuration: config)
    if browser { view.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" }
    let prior = URL(string: (outside || previous) ? "webtest://other/start" : "about:blank")!
    if mode != "first" {
        view.load(URLRequest(url: prior))
        spin(3) { view.url == prior && !view.isLoading }
        guard view.url == prior && !view.isLoading else { print("FAIL prior"); return false }
    }
    let target = URL(string: "webtest://lab/")!
    let cold = URL(string: target.absoluteString + "#reply=" + String(repeating: "a", count: 32))!
    let clean = spent || paired || duplicate || outside || ["warm","window-warm","window-hash","window-external","manual","reload"].contains(mode)
    let redirect = URL(string:"webtest://other/redirect")!
    view.load(URLRequest(url: mode == "replace" ? redirect : clean ? target : cold))
    let stack = view.backForwardList
    func back() -> Bool {
        if ["spent-indexed","window-indexed"].contains(mode), let item = stack.backItem { return view.go(to: item) != nil }
        return view.goBack() != nil
    }
    // Inspect the viewer exit and every later traversal, not the transient
    // loading of the child. The native history can show a child's opaque URL
    // even while the top document's live DOM still describes the app.
    var leavingViewer = false
    func alias() -> Bool {
        leavingViewer && (view.url?.absoluteString == "about:srcdoc" ||
            stack.currentItem?.url.absoluteString == "about:srcdoc")
    }
    var handled = 0
    while true {
        spin(5) { lab.trace.count > handled || alias() || view.url == prior && lab.trace.contains("BACK") }
        if alias() { print("FAIL child URL", mode, lab.trace); return false }
        if paired && lab.trace.count == handled && lab.trace.last == "BACK" {
            print("FAIL one Back did not restore the previous screen", mode, lab.trace); return false
        }
        if lab.failed || lab.trace.count == handled { break }
        let event = lab.trace[handled]
        handled += 1
        if event == "DONE" { break }
        if event == "RELOAD" {
            guard view.backForwardList.backList.map({ $0.url }) == [prior,target],
                  view.reload() != nil else { return false }
        }
        if event == "LEFT DOCUMENT" && mode != "reload" { break }
        if (spent || mode == "pair-photo") && (event == "BACK" || event == "CLOSE VIEWER") { leavingViewer = true }
        if event == "BACK", !back() { break }
        if event == "LEAVE" {
            if mode == "replace" && stack.backItem?.url == target {
                guard back() else { return false }
                spin(1) { stack.backItem?.url == prior }
                spin(0.2)
            }
            guard outside || previous, view.url == target, back() else { return false }
            spin(2) { view.url == prior && !view.isLoading && lab.trace.contains("LEFT DOCUMENT") }
            let ok = view.url == prior && stack.currentItem?.url == prior && !view.isLoading &&
                lab.trace.contains("LEFT DOCUMENT") && !lab.failed
            print(mode, ok ? "returned to outside" : "FAIL trapped Back", lab.trace)
            return ok
        }
        if event == "FORWARD", view.goForward() == nil { break }
        if event == "SPEND AND LAUNCH" {
            if stack.backItem?.url == target {
                guard back() else { return false }
                spin(2) { stack.backItem?.url == prior || view.url == prior }
                spin(0.2)
            }
            guard view.url == target && stack.currentItem?.url == target &&
                stack.backList.map({ $0.url }) == [prior] && !lab.trace.contains("LEFT DOCUMENT") else {
                print("FAIL directory landing", mode, lab.trace); return false
            }
        }
        if event.hasPrefix("LAUNCH ") || event == "SPEND AND LAUNCH" {
            let locator = String(repeating: spent ? "b" : String(event.suffix(1)), count: 32)
            view.load(URLRequest(url: URL(string: target.absoluteString + "#reply=" + locator)!))
        }
        if event == "ROOT BACK" {
            guard view.backForwardList.backList.map({ $0.url }) == [prior,target],
                  view.goBack() != nil else { print("FAIL root stack", mode, lab.trace); return false }
            if mode == "pair-spent" { continue }
            spin(2) { view.backForwardList.backItem?.url == prior || view.url == prior }
            spin(0.2)
            guard view.url == target && view.backForwardList.backList.map({ $0.url }) == [prior] else {
                print("FAIL root destination", mode, lab.trace); return false
            }
            view.evaluateJavaScript("dispatchEvent(new Event('checked-root'))")
        }
        // Only intentional manual actions, never the notification itself.
        if event == "VIEWER" {
            view.evaluateJavaScript("""
            const tile=document.createElement('canvas')
            tile.width=32;tile.height=24
            tile.getContext('2d').fillRect(0,0,32,24)
            $('viewerPhoto').src=tile.toDataURL()
            present($('viewer'))
            """)
        }
        if event == "CLOSE VIEWER" { view.evaluateJavaScript("$('closePhoto').click()") }
        if event == "DIALOG" { view.evaluateJavaScript("present($('settings'))") }
        if event == "DOCUMENT" { view.evaluateJavaScript("openDocument(12,currentFile('beta',12,0))") }
        if event.hasPrefix("OPEN ") {
            let peer = event.dropFirst(5)
            view.evaluateJavaScript("document.querySelector('.peer[data-peer=\(peer)]').click()")
        }
    }
    spin(0.2)
    print(mode, lab.trace, view.url?.absoluteString ?? "nil")
    if before && view.url == prior && lab.trace.contains("BACK") && !lab.failed {
        print("Reproduced native skip")
        return true
    }
    let reloads = mode == "reload" ? 1 : 0
    return !lab.failed && view.url == target && (!(spent || paired) || stack.currentItem?.url == target) && lab.trace.last == "DONE" &&
        lab.trace.filter { $0 == "RELOAD" }.count == reloads &&
        lab.trace.filter { $0 == "LEFT DOCUMENT" }.count == reloads
}

var success = true
let pairs = ["pair-worker","pair-external","pair-manual","pair-photo","pair-newer","pair-spent"]
let windows = ["window-cold","window-warm","window-button","window-indexed","window-legacy","window-previous",
               "window-hash","window-external","window-duplicate","window-legacy-duplicate"]
let trials = before ? ["cold","warm"] : args.contains("--pairs") ? pairs : args.contains("--windows") ? windows :
    ["cold","warm","first","repeat","again","hash","dialog","document","lock","button","forward","manual","expired","external","reload",
     "spent","spent-indexed","spent-close","tab","outside","replace","race"] + pairs + windows
for mode in trials {
    if !trial(mode) { success = false }
}
if !success { exit(1) }
