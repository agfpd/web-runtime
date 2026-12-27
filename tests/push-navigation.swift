// macOS: swift tests/push-navigation.swift [package-root] [--before]
// System WKWebView's UI-process Back may skip entries that history.back()
// visits. A synthetic touch checks the page's half of the contract, NOT
// whether an actual iPhone delivers the event or honors preventDefault.
import AppKit
import Foundation
import WebKit

let args = CommandLine.arguments.dropFirst()
let before = args.contains("--before")
let root = args.first { $0 != "--before" } ?? "."
let html = try String(contentsOfFile: root + "/src/client.html", encoding: .utf8)
_ = NSApplication.shared

final class Lab: NSObject, WKURLSchemeHandler, WKScriptMessageHandler {
    var trace: [String] = []
    var failed: Bool { trace.contains { $0.hasPrefix("FAIL") } }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let data = Data(html.utf8)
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
    let lab = Lab()
    let config = WKWebViewConfiguration()
    if #available(macOS 14, *) { config.preferences.inactiveSchedulingPolicy = .none }
    config.websiteDataStore = .nonPersistent()
    config.setURLSchemeHandler(lab, forURLScheme: "webtest")
    config.userContentController.add(lab, name: "note")
    // Run from the document itself. Evaluating JS from the host can confer
    // user activation and make the negative control incorrectly pass.
    let script = """
    if (location.protocol==='webtest:') {
      const mode='\(mode)', before=\(before)
      const say=s=>webkit.messageHandlers.note.postMessage(s)
      const check=(ok,why)=>{if(!ok){say('FAIL '+why);throw Error(why)}}
      addEventListener('error',e=>say('FAIL '+e.message))
      addEventListener('unhandledrejection',e=>say('FAIL '+e.reason))
      Object.defineProperty(document,'hidden',{value:false})
      Object.defineProperty(navigator,'standalone',{value:true})
      Object.defineProperty(navigator,'maxTouchPoints',{value:5})
      Object.defineProperty(navigator,'serviceWorker',{value:new EventTarget()})
      window.EventSource=class extends EventTarget{close(){}}
      window.gateReady=window.gateContinuity=true
      const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
      let resolves=0, pushes=0, backs=0, pops=0, owner
      const push=history.pushState, back=history.back
      history.pushState=function(...args){
        check(!navigator.userActivation?.hasBeenActive,'unexpected activation')
        const result=push.apply(this,args)
        pushes++
        say('push:'+history.state.level+' length:'+history.length)
        return result
      }
      history.back=function(){
        backs++
        return back.call(this)
      }
      addEventListener('popstate',e=>{
        pops++
        say('pop:'+e.state?.level)
        check(e.state?.level===0&&e.state.consolePage===owner,'foreign destination')
        if(mode==='lock'&&document.body.inert){
          setTimeout(()=>{
            document.body.inert=false
            dispatchEvent(new Event('gate-resume'))
          },20)
        }
      })
      window.fetch=async(path,init)=>{
        const route=new URL(path,location.href).pathname
        if(route==='/api/gate-push/resolve'){
          resolves++
          const second=JSON.parse(init.body).route==='b'.repeat(32)
          say(second?'resolve:B':'resolve:A')
          return Response.json({peer:second?'gamma':'beta'})
        }
        const rows={
          '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1',gatePush:true},
          '/api/fleet/snapshot':{peers:['beta','gamma'].map(personality=>({personality,intelligence:'artificial',runtimes:[]}))},
          '/api/messages':{messages:[],sessionStarts:[],hasOlder:false},
          '/api/turns':{turns:[],hasOlder:false}
        }
        return Response.json(rows[route]||{})
      }
      function notify(){
        const event=new Event('message')
        Object.assign(event,{origin:location.origin,ports:[],source:{scriptURL:new URL('/gate-sw.js',location.origin).href},
          data:{type:'gate-reply',route:'b'.repeat(32)}})
        navigator.serviceWorker.dispatchEvent(event)
        dispatchEvent(new Event('focus'))
      }
      function touch(type,x,cancelable=true){
        const t={identifier:7,clientX:x,clientY:300}
        const e=new Event(type,{bubbles:true,cancelable})
        Object.assign(e,{touches:type==='touchend'?[]:[t],changedTouches:[t]})
        document.querySelector('#log').dispatchEvent(e)
        check(!document.querySelector('main.edge-back')&&!document.querySelector('#chat').style.transform,'JS preview')
        return e.defaultPrevented
      }
      addEventListener('load',()=>{
        let phase=0
        const again=mode==='again', second=again||mode==='repeat'
        const timer=setInterval(()=>{
          if(phase===0&&state.selected==='beta'&&state.historyLoaded.beta){
            owner=history.state.consolePage
            check(owner&&history.state.level===1&&history.length===(mode==='first'?2:3),'initial stack')
            if(again){phase=1;history.back();return}
            if(second)notify()
            phase=2
          }
          if(phase===1&&pops===1&&state.selected===null){
            phase=2;notify();return
          }
          if(phase===2&&(!second||state.selected==='gamma'&&state.historyLoaded.gamma)){
            clearInterval(timer)
            check(resolves===(second?2:1)&&pushes===(again?2:1),'duplicate or missing navigation')
            check(history.state.level===1&&history.state.consolePage===owner,'lost chat')
            if(mode==='native'){say('NATIVE');return}
            const claim=mode!=='first'&&!before
            // Uncancellable touch must leave even the vulnerable path alone.
            touch('touchstart',6,false);touch('touchmove',145);touch('touchend',240)
            check(backs===pops&&!goingBack,'uncancellable touch navigated')
            const prevented=touch('touchstart',6)
            say('prevented:'+prevented)
            check(prevented===claim,'touch ownership')
            touch('touchmove',145);touch('touchend',240)
            if(!claim){check(backs===pops&&!goingBack,'unexpected fallback');say('NATIVE');return}
            if(mode==='lock'){document.body.inert=true;dispatchEvent(new Event('gate-suspend'))}
          }
        },50)
        const done=setInterval(()=>{
          if(!owner||pops!==(again?2:1)||state.selected!==null||document.body.inert)return
          clearInterval(done)
          check(history.state.consolePage===owner&&history.state.level===0&&level===0&&!goingBack,'wrong list')
          const scripted=!before&&mode!=='first'&&mode!=='native'
          check(backs===Number(again)+Number(scripted),'unexpected history.back count')
          check(!document.body.classList.contains('chatting')&&document.querySelector('#peers').clientHeight,'list hidden')
          say('LIST')
        },40)
      })
    }
    """
    config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 402, height: 874), configuration: config)
    let prior = URL(string: "about:blank")!
    if mode != "first" {
        view.load(URLRequest(url: prior))
        spin(3) { view.url == prior && !view.isLoading }
        guard view.url == prior && !view.isLoading else { print("FAIL blank"); return false }
    }
    let target = URL(string: "webtest://lab/")!
    view.load(URLRequest(url: URL(string: target.absoluteString + "#reply=" + String(repeating: "a", count: 32))!))
    spin(5) { lab.failed || lab.trace.contains("NATIVE") || lab.trace.contains("LIST") }
    if lab.trace.contains("NATIVE") {
        guard view.goBack() != nil else { print("FAIL no Back",mode,lab.trace); return false }
        spin(3) { lab.failed || lab.trace.contains("LIST") || view.url == prior }
    }
    spin(0.3)
    // The native-only control can change as WebKit evolves. Report it
    // without requiring the OS to continue skipping the directory.
    let escaped = (mode == "native" || before) && mode != "first" && view.url == prior
    let count = lab.trace.filter { $0 == "pop:0" }.count
    print(mode, lab.trace, view.url?.absoluteString ?? "nil", escaped ? "NATIVE SKIP" : "")
    if lab.failed { return false }
    if escaped { return count == (mode == "again" ? 1 : 0) }
    return view.url == target && lab.trace.contains("LIST") && count == (mode == "again" ? 2 : 1)
}

var success = true
for mode in ["native","first","cold","repeat","again","lock"] {
    if !trial(mode) { success = false }
}
if !success { exit(1) }

