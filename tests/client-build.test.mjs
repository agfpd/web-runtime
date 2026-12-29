import {test,expect} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {assemble, check} from '../client/build.mjs'

test('checked-in client is exactly the page from source', () => check())

test('assembly checks named providers, ownership, order and drift', () => {
  const dir=mkdtempSync(join(tmpdir(),'client-build-'))
  try {
    const put=(name,text)=>writeFileSync(join(dir,'client',name),text)
    mkdirSync(join(dir,'client/demo'),{recursive:true})
    mkdirSync(join(dir,'src'))
    const manifest=includes=>put('index.html','<script>\n'+includes.map(f=>'@include demo/'+f+'\n').join('')+'</script>\n')
    const one='one.mjs',two='two.mjs'
    put('demo/'+one,'export { value };\nconst value=3;\n\n')
    put('demo/'+two,"import { value } from './one.mjs';\nexport { total };\nconst total=value+1;\n")
    manifest([one,two])
    const page='<script>\n\'use strict\';\nconst value=3;\n\nconst total=value+1;\n</script>\n'
    expect(assemble(join(dir,'client'))).toBe(page)
    writeFileSync(join(dir,'src/client.html'),page+' ')
    expect(()=>check(dir)).toThrow('stale')
    for(const [files,reason] of [
      [[two,one],'eager import'],[[one],'Not included'],
      [[one,two,one],'duplicate'],[[one,two,'../demo/one.mjs'],'Unknown'],
    ]){
      manifest(files)
      expect(()=>check(dir)).toThrow(reason)
    }
    manifest([one,two])
    put('demo/'+two,'export { total };\nconst other=0;\n')
    expect(()=>check(dir)).toThrow('not defined')
    // A spelling match in the page is not an import, even from a callback.
    put('demo/'+one,'export { value };\nlet value=3, privateCount=0;\n')
    for (const [code,reason] of [
      ['export { total }; const total=()=>value;', 'undeclared value'],
      ["import { privateCount } from './one.mjs';", 'missing export privateCount'],
      ["import { value } from './one.mjs'; const bump=()=>value++;", 'cannot assign import value'],
      ["import { value } from './one.mjs'; state.value=value;", 'undeclared state'],
    ]) {
      put('demo/'+two,code+'\n')
      expect(()=>check(dir)).toThrow(reason)
    }
    // A listener may bind to a later module but must see its live value.
    manifest([two,one])
    put('demo/'+two,"import { value } from './one.mjs';\nconst get=()=>value;\n")
    put('demo/'+one,"export { value };\nlet value=1; value++;\n")
    const script=assemble(join(dir,'client')).split('<script>')[1].split('</script>')[0]
    expect(new Function(script+'return get()')()).toBe(2)
    for(const file of [one,two])put('demo/'+file,'export {};\nfunction duplicate(){}\n')
    expect(()=>assemble(join(dir,'client'))).toThrow('also declared in demo/two.mjs: duplicate')
  }finally{rmSync(dir,{recursive:true,force:true})}
})
