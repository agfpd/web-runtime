"""W29 isolated end-to-end assessment privacy check. Run manually, not in CI:
    python3 -B tests/dialog-assessment.py [web-source] [--projects workspace]

Requires the private macOS W29 stage-1 fixtures (27 Dec 2026 or compatible):
  - workspace/w29-codex-lab: serve.py, harness.py, iap-test.py with UsageStub,
    the fenced assessment DRIVER, and lifecycle.cli;
  - workspace/iapeer-w29: core with dialog/service.ts and dependencies installed;
  - workspace/w29-acceptance: direct.py with the loopback Fleet directory fixture.
Use the same Python (websockets, compression.zstd), Bun and Codex CLI 0.180.0
as serve.py. Web source defaults to this checkout; workspace to ~/Projects.
No live endpoints, accounts or push subscriptions: real Web and core copies
in lab_home, Codex under W29_POLICY, local synthetic Responses and Fleet.
The Push assertion is against Web's Unix-socket gate feed, not device delivery.
The late-attach pair shrinks only Web's inbound scan to 64 bytes. Service and
literal have identical text and both cross a Web restart before their tool.
"""
import argparse,contextlib,concurrent.futures,http.client,json,os,re,runpy,shutil
import socket,sqlite3,subprocess as sp,sys,threading,time,uuid
from pathlib import Path

if __name__!='__main__' or not sys.dont_write_bytecode or sys.flags.optimize:
    raise SystemExit('Run directly with python3 -B and assertions enabled')
args=argparse.ArgumentParser(description=__doc__)
args.add_argument('web',type=Path,nargs='?',default=Path(__file__).resolve().parents[1])
args.add_argument('--projects',type=Path,default=Path.home()/'Projects')
options=args.parse_args()
os.umask(0o077)
os.environ.pop('W29_FEED_DIR',None)
PROJECT=options.projects.expanduser().resolve()
LAB=PROJECT/'w29-codex-lab'
sys.path.insert(0,str(LAB))
IAP=runpy.run_path(str(LAB/'iap-test.py'))
direct=runpy.run_path(str(PROJECT/'w29-acceptance/direct.py'))
from serve import prepare,current,host
from harness import lab_home
from lifecycle import cli
eventually=direct['eventually']
directory=direct['directory']
class Stub(IAP['UsageStub']):
    def fixed_call(self,data,n):
        lab=self.server.lab
        super().fixed_call(data,n)
        if lab.action:
            lab.action=False
            # Single local no-op. No model-supplied shell, no approval overrides.
            return dict(type='function_call',name='exec_command',call_id='fixed_'+str(n),status='completed',
                        arguments=json.dumps({'cmd':'/usr/bin/true','login':False}),id='fc_'+str(n))

def run(lab,c,pkg):
    h=lab.root
    assert re.fullmatch('/private/tmp/w29-[A-Za-z0-9_-]+',str(h))
    assert c['env']['IAPEER_TEST_SANDBOX']=='1' and c['env']['HOME']==str(h) and c['env']['IAPEER_ROOT']==str(h/'iap')
    assert c['env']['CODEX_HOME']==str(h/'home') and 'deny network-outbound' in lab.env['W29_POLICY']
    assert c['peer']=='w29' and c['owner']=='fixture' and c['ownerCwd']==str(h/'owner')
    web=h/'web'
    for k in ('src','vendor'):shutil.copytree(pkg/k,web/k)
    shutil.copyfile(pkg/'package.json',web/'package.json')
    (h/'core/iap-check.ts').write_text(IAP['DRIVER'])
    port=c['webPort']
    assert 1024<port<65536 and port!=8787
    feed=h/'feed/feed'
    assert Path(c['feedDir'])==feed.parent
    env={**c['env'],'WEB_RUNTIME_IAP_BIN':c['bin'],'WEB_RUNTIME_GATE_PUSH_SOCKET':str(feed),
         'WEB_RUNTIME_PORT':str(port),'BUN_INSTALL_AUTO':'disable'}
    wires=[];acts=[];messages=[]
    def api(path,text=None):
        conn=http.client.HTTPConnection('127.0.0.1',port,timeout=38)
        try:
            if text is None: conn.request('GET','/api/'+path)
            else:
                conn.request('POST','/api/'+path,json.dumps(dict(peer='w29',message=text)),
                    {'X-Chat-ID':str(uuid.uuid4()),'X-Iapeer-Peer':'w29','Content-Type':'application/json'})
            r=conn.getresponse();data=r.read()
            assert r.status==200,(r.status,path,data[:160])
            return json.loads(data)
        finally: conn.close()
    @contextlib.contextmanager
    def subscribe(path,items,unix=False):
        s=socket.socket(socket.AF_UNIX if unix else socket.AF_INET)
        s.settimeout(42)
        try:
            s.connect(str(feed) if unix else ('127.0.0.1',port))
            s.sendall(('GET /api/'+path+' HTTP/1.1\r\nHost: localhost\r\n\r\n').encode())
            r=http.client.HTTPResponse(s);r.begin()
            assert r.status==200,(r.status,path)
            def read():
                while True:
                    try:line=r.readline()
                    except (OSError,http.client.HTTPException):break
                    if not line:break
                    if line.startswith(b'data: '):items.append(json.loads(line[6:]))
            t=threading.Thread(target=read,daemon=True);t.start()
            yield
            assert t.is_alive(),('feed ended',path)
        finally:
            with contextlib.suppress(OSError):s.shutdown(socket.SHUT_RDWR)
            s.close()
    @contextlib.contextmanager
    def boot():
        with (h/'test.log').open('ab') as log:
            p=sp.Popen([str(h/'bun'),'--no-install',str(web/'src/cli.ts'),'run','--port',str(port)],
                 env=env,cwd=c['ownerCwd'],stdin=sp.PIPE,stdout=log,stderr=log)
        try:
            def ready():
                assert p.poll() is None,'Web died'
                if feed.is_socket():
                    try:return api('meta')['owner']=='fixture'
                    except OSError:pass
            eventually(ready,12)
            api('fleet/snapshot')
            with subscribe('gate-push/events',wires,True),subscribe('activity?peer=w29',acts):
                yield
        finally:
            if p.poll() is None:p.terminate()
            p.wait(timeout=15)
    def rows():return api('messages?peer=w29&limit=40')['messages']
    def turns():return api('turns?peer=w29&limit=40')['turns']
    def curs():
        for db in (h/'iap').rglob('dialog.sqlite'):
            try:
                with contextlib.closing(sqlite3.connect('file:'+str(db)+'?mode=ro',uri=True)) as d:
                    row=d.execute('SELECT cursor FROM cursors LIMIT 1').fetchone()
                    if row:return row[0]
            except sqlite3.OperationalError:continue
    def sync():
        b=current(lab)
        target=b['epoch']+':'+str(b['observedTo'])
        eventually(lambda:curs()==target,10)
    def raw():
        b=current(lab)
        path=Path(b['path'])
        assert path.resolve().is_relative_to(h/'home/sessions')
        if not path.is_file():return []
        data=path.read_bytes()[:b['observedTo']]
        off=0;out=[]
        for line in data.splitlines(keepends=True):
            if line.endswith(b'\n'):
                row=json.loads(line)
                out.append((off,row.get('payload',{})))
            off+=len(line)
        return out
    def stage(tag):
        lab.replies=(tag+'-progress',tag+'-answer')
        lab.action=True
    def safe(tag,expected):
        assert [m['text'] for m in rows()]==expected,('messages',tag,[m['text'][:40] for m in rows()])
        assert [m['text'] for m in api('messages?peer=w29&scope=sessions&limit=40')['messages']]==expected
        assert [m['text'] for m in api('messages?peer=w29&after=0&limit=40')['messages']]==expected
        previews=api('chat-previews')['previews']
        assert len(previews)==1 and previews[0]['text']==expected[-1],('preview',previews)
        for blob in [rows(),acts,turns(),previews,wires]:
            assert 'PRIVATE-' not in json.dumps(blob),('private in web',tag)
        assert wires==[dict(id=m['id'],peer='w29') for m in rows() if m['dir']=='in'],('push',tag,len(wires))
    def submit(text,tag):
        stage(tag)
        before=len(acts)
        result=api('send',text)
        assert result.get('ok') or result.get('status')=='unknown',result
        finish_submit(text,tag,before)
    def finish_submit(text,tag,before):
        messages.extend([text,*lab.replies])
        eventually(lambda:len(rows())>=len(messages))
        eventually(lambda:len(wires)>=2*len(messages)//3)
        eventually(lambda:len(turns())>=len(messages)//3)
        sync();time.sleep(.6)
        safe(tag,messages)
        assert rows()[-3]['mode']=='native'
        assert len(turns())==len(messages)//3,turns()
        assert any(e.get('kind')=='tool' for e in acts[before:]),acts[before:][-6:]
        print('PASS ordinary',tag,len(messages),'messages,',len(turns()),'turns,',len(wires),'push',flush=True)
    def start_service(tag):
        def clients():
            return [claim['client'] for f in lab.pin.parent.glob('service-*.json') for claim in json.loads(f.read_text())['claims']]
        previous=set(clients())
        stage('PRIVATE-'+tag);(h/'hold').touch(exist_ok=False)
        sent=pool.submit(IAP['run'],lab,'assessment')
        before=len(acts)
        def observed():
            ids=[cid for cid in clients() if cid not in previous]
            if not ids:return
            for off,p in reversed(raw()):
                item=p.get('item') or {}
                if p.get('type')=='item_completed' and item.get('type')=='UserMessage' and item.get('client_id')==ids[-1]:
                    return p['turn_id'],item['content'][0]['text']
        t,text=eventually(observed,12)
        sync();time.sleep(.8)
        assert text.startswith('[iapeer assessment v1 id=')
        assert not [e for e in acts[before:] if e.get('kind') in ('tool','text','inbound','inbound-step','thinking')],acts[before:]
        safe(tag+'-hold',messages)
        print('PASS real fenced service input, cursor consumed before any speech:',tag,flush=True)
        return (tag,sent,t,text,before,curs())
    def release(ctx):
        tag,f,t,text,_,cur=ctx
        (h/'hold').unlink()
        result=f.result(timeout=20)
        assert result['result']['ok'] and result['message']==text,result['result']
        eventually(lambda:any(p.get('type')=='task_complete' and p.get('turn_id')==t for _,p in raw()),18)
        speech=[(off,p) for off,p in raw() if p.get('turn_id')==t and p.get('type')=='item_completed' and (p.get('item') or {}).get('type')=='AgentMessage']
        assert len(speech)==2 and 'PRIVATE-'+tag in json.dumps(speech)
        # A suppressed turn must actually contain a native tool gesture too.
        service=[p for off,p in raw() if int(cur.split(':')[1])<=off<speech[0][0]]
        assert any(p.get('type')=='function_call' and p.get('name')=='exec_command' for p in service)
        assert int(cur.split(':')[1])<=speech[0][0]
        ctx_pages[t]=[offset for offset,_ in speech]
    ctx_pages={}
    def verify_pages(tag,t):
        for offset in ctx_pages[t]:
            result=cli(c,'events','w29','--cursor',current(lab)['epoch']+':'+str(offset))
            assert not [e for e in result['events'] if e['turnId']==t]
        print('PASS native private commentary/final exist, CLI pages starting at either item omit both',tag,flush=True)
    def verify_service(ctx):
        tag,_,t,text,before,_=ctx
        sync();time.sleep(1)
        safe(tag,messages)
        verify_pages(tag,t)
        actual=turns()
        assert len(actual)==len(messages)//3,('private turn',tag,actual[len(messages)//3:])
        extra=[e['kind'] for e in acts[before:] if e.get('kind')]
        assert not extra,('private activity',tag,extra)
        print('PASS private absent: messages, scoped/history recovery, activity SSE + turns, preview, push:',tag,flush=True)
    def check_late_input(ctx,public):
        # Both readers must open at EOF *after* the real UserMessage is
        # witnessed and outside the bounded tail, but before the first tool.
        service,text=ctx[2:4]
        def observed():
            for off,p in reversed(raw()):
                item=p.get('item') or {}
                if p.get('type')!='item_completed' or item.get('type')!='UserMessage':continue
                if item['content'][0]['text']!=text or (p['turn_id']!=service)!=public:return
                cid=item['client_id']
                assert (cid.startswith('0d1a') and cid[14]=='8')==public
                assert off+64<current(lab)['observedTo']
                return off
        start=eventually(observed,12)
        sync()
        assert not any(p.get('type') in ('function_call','task_complete') for off,p in raw() if off>start)
    try:
        with directory(h/'iap'),host(lab),concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            try:
                with boot():
                    submit('ordinary start','warm')
                    a=start_service('live')
                    release(a);verify_service(a)
                    submit(a[3],'live-quote')
                    b=start_service('restart')
                release(b)
                with boot():
                    verify_service(b)
                    submit(b[3],'restart-quote')
                with boot():
                    sync();time.sleep(.9);safe('replay',messages)
                    assert len(turns())==3,turns()
                    print('PASS repeated restart, no extra stream/history/push; identical Web quotes visible',flush=True)
                    late=start_service('late-attach')
                    check_late_input(late,False)
                env['WEB_RUNTIME_INBOUND_SCAN_BYTES']='64'
                with boot():
                    time.sleep(1)
                    release(late);verify_service(late)
                    # Same bytes, this time a real Web request with durable proof.
                    stage('late-quote');(h/'hold').touch(exist_ok=False)
                    result=api('send',late[3])
                    assert result.get('ok') or result.get('status')=='unknown',result
                    check_late_input(late,True)
                    eventually(lambda:len(rows())==len(messages)+1)
                    assert rows()[-1]['mode']=='native' and rows()[-1]['text']==late[3]
                with boot():
                    time.sleep(1)
                    before=len(acts)
                    (h/'hold').unlink()
                    finish_submit(late[3],'late-quote',before)
                    submit('ordinary after late attach','after-late')
                with boot():
                    sync();time.sleep(.9);safe('late-replay',messages)
                    assert len(turns())==5,turns()
                    print('PASS late attach: no private activity; exact quote and following public turn survive',flush=True)
            finally:
                (h/'hold').unlink(missing_ok=True)
    except Exception:
        if (h/'test.log').is_file():
            for line in (h/'test.log').read_text().splitlines()[-10:]:print(line[:200],file=sys.stderr)
        raise
with lab_home(Stub) as lab:
    lab.stop=threading.Event()
    run(lab,prepare(lab),options.web.expanduser().resolve())
