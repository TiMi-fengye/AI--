'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const python = process.platform === 'win32' ? 'python' : 'python3';
const script = path.resolve(__dirname, '../deploy/apply-comp-time-import.py');
const bridge = `import importlib.util,json,sys
sys.dont_write_bytecode=True
s=importlib.util.spec_from_file_location('comp_time_release',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
v=json.loads(sys.stdin.buffer.read().decode('utf-8'));exec(v['code'])
`;
function invoke(code) {
  const result = spawnSync(python, ['-c', bridge, script], {input: JSON.stringify({code}), encoding: 'utf8', timeout: 15000});
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}
const fixture = `import copy,pathlib,tempfile,os
def model():
 current,candidates,rows={},{},{}
 for name in m.CODE:
  original=('/* existing production '+name+' */\\nconst value="old";\\n').encode()
  candidate=original.replace(b'"old"',b'"new"')
  current[name]=None if name in m.NEW else original;candidates[name]=candidate
  item={'beforeSha256':None if name in m.NEW else m.rel.canonical_hash(original),'afterSha256':m.rel.canonical_hash(candidate)}
  if name in m.PATCHED:item['patches']=[{'old':'const value="old";','new':'const value="new";'}]
  rows[name]=item
 current[m.HTML]=b'old architecture';candidates[m.HTML]=b'new architecture'
 return current,candidates,{'schemaVersion':1,'files':rows}
`;

test('import release manifest restricts the seven code paths and refuses private destinations or ambiguous patch definitions', () => {
  const result = invoke(fixture + `
_,_,valid=model();assert m.validate_release(valid)==valid
bad=[]
for name in ['../../etc/passwd','server/config.json','server/data/snapshot.json',m.HTML]:
 value=copy.deepcopy(valid);value['files'][name]=value['files'].pop(m.NEW[0]);bad.append(value)
value=copy.deepcopy(valid);del value['files'][m.PATCHED[0]];bad.append(value)
for key in ['beforeSha256','afterSha256']:
 value=copy.deepcopy(valid);value['files'][m.PATCHED[0]][key]='bad';bad.append(value)
value=copy.deepcopy(valid);value['files'][m.NEW[0]]['beforeSha256']='a'*64;bad.append(value)
for patches in [[],[{'old':'','new':'new'}],[{'old':'x','new':'x'}],[{'old':'x','new':'y'},{'old':'x','new':'z'}]]:
 value=copy.deepcopy(valid);value['files'][m.PATCHED[0]]['patches']=patches;bad.append(value)
for value in bad:
 try:m.validate_release(value)
 except m.Refused:pass
 else:raise AssertionError('unsafe manifest accepted')
print(json.dumps({'ok':True}))`);
  assert.deepEqual(result, {ok: true});
});

test('fixed manifest byte digest and duplicate JSON fields are checked before inspecting production', () => {
  const result = invoke(fixture + `
with tempfile.TemporaryDirectory() as folder:
 root=pathlib.Path(folder);target=root/m.MANIFEST;target.parent.mkdir();_,_,valid=model()
 raw=json.dumps(valid).encode();target.write_bytes(raw);assert m.load_release(root,m.rel.raw_hash(raw))==valid
 for value,expected in [(raw+b' ',m.rel.raw_hash(raw)),(b'{"schemaVersion":1,"schemaVersion":1,"files":{}}',None),(b'bad json',None)]:
  target.write_bytes(value)
  try:m.load_release(root,expected or m.rel.raw_hash(value))
  except m.Refused:pass
  else:raise AssertionError('unreviewed manifest accepted')
print(json.dumps({'ok':True}))`);
  assert.deepEqual(result, {ok: true});
});

test('candidate staging patches production authentication instead of copying development auth and isolates actual integration tests', () => {
  const result = invoke(fixture + `
with tempfile.TemporaryDirectory() as folder:
 root=pathlib.Path(folder);source=root/'release';source.mkdir();stage=root/'candidate';stage.mkdir();current,candidates,document=model()
 support={name:('production-only '+name).encode() for name in m.SUPPORT}
 for name in (*m.NEW,m.HTML,*m.DOCS,m.TEST,'scripts/generate-architecture.cjs'):
  target=source/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(candidates.get(name,b'public fixture'))
 dev=source/m.PATCHED[0];dev.parent.mkdir(parents=True,exist_ok=True);dev.write_bytes(b'unrelated development OTP implementation')
 os.environ['HR_DATA_DIR']='/private/not-used';os.environ['HR_MYSQL_PASSWORD']='synthetic-not-real';os.environ['NODE_OPTIONS']='--require private-not-used'
 calls=[]
 def run(args,**options):calls.append((list(map(str,args)),copy.deepcopy(options)));return b''
 m.helper.run=run
 result=m.freeze_release(source,stage,current,document,support)
 assert result==candidates and len(result)==8
 assert result[m.PATCHED[0]]!=dev.read_bytes() and (stage/m.SUPPORT[0]).read_bytes()==support[m.SUPPORT[0]]
 tests=[row for row in calls if '--test' in row[0]];assert len(tests)==1
 assert tests[0][1]['env']['HR_COMP_TIME_AUTH_TEST_MODULE']==str(stage/m.PATCHED[0])
 assert tests[0][1]['env']['HR_COMP_TIME_IMPORT_MODULE']==str(stage/m.NEW[0])
 assert calls[-1][0][-1]=='--check' and calls[-1][0][1].endswith('generate-architecture.cjs')
 assert all('HR_DATA_DIR' not in options['env'] and 'HR_MYSQL_PASSWORD' not in options['env'] and 'NODE_OPTIONS' not in options['env'] for _,options in calls)
 changed=copy.deepcopy(document);changed['files'][m.PATCHED[0]]['afterSha256']='0'*64;calls.clear()
 try:m.freeze_release(source,stage,current,changed,support)
 except m.Refused:pass
 else:raise AssertionError('wrong production result accepted')
 assert calls==[]
print(json.dumps({'ok':True}))`);
  assert.deepEqual(result, {ok: true});
});

const transaction = fixture + `
with tempfile.TemporaryDirectory() as folder:
 root=pathlib.Path(folder);m.APP=root/'app';m.APP.mkdir();data=root/'data';data.mkdir();business=data/'synthetic.json';business.write_bytes(b'current runtime data')
 backup=root/'recovery';backup.mkdir();full=root/'verified-full-backup';full.mkdir();(full/'KEEP').write_bytes(b'complete private backup')
 gate=root/'write.hold';current,candidates,_=model();support={name:b'production-only approval code' for name in m.SUPPORT}
 for name,raw in {**current,**support}.items():
  target=m.APP/name;target.parent.mkdir(parents=True,exist_ok=True)
  if raw is not None:target.write_bytes(raw)
 state={'active':'active','install':0,'failed':False,'sql':'unchanged database','committed':False};trace=[];timer={'active':'active','enabled':'enabled'};tools={'core':'unchanged backup tool'}
 m.rel.timer_state=lambda:dict(timer);m.rel.backup_state=lambda digest:dict(tools)
 m.rel.protected_source=lambda *args,**options:None;m.base.protected_source=lambda *args,**options:None;m.base.sync_parent=lambda *args:None
 m.rel.data_hashes=lambda location:{'synthetic':m.helper.digest(business)};m.rel.stable_sql_digest=lambda *args:state['sql']
 def run(args,**options):
  trace.append(tuple(map(str,args)))
  if args[:2]==['systemctl','stop']:state['active']='inactive'
  if args[:2]==['systemctl','start']:state['active']='active'
  return b''
 m.helper.run=run;m.helper.system_value=lambda key:m.OWNER if key=='User' else state['active']
 def create_hold(gid):gate.write_bytes(b'our gate');return {'content':b'our gate'}
 def intact(record):assert gate.read_bytes()==record['content']
 def clear(record,on_commit=None):
  intact(record);gate.unlink()
  if on_commit:on_commit();state['committed']=True
 m.rel.create_hold=create_hold;m.rel.hold_intact=intact;m.rel.clear_hold=clear
 def install(target,raw,gid):
  assert gid==71;target.write_bytes(raw);state['install']+=1;trace.append(('installed',str(target.relative_to(m.APP))))
  if mode=='partial' and state['install']==3 and not state['failed']:
   state['failed']=True;raise m.Refused('synthetic install failure')
 def create(target,raw,gid,on_created=None):
  if mode=='raced' and target.name=='comp-time-import.js':target.write_bytes(b'unknown raced source');raise FileExistsError('synthetic race')
  install(target,raw,gid)
  if on_created:on_created((target.stat().st_dev,target.stat().st_ino))
 m.rel.atomic_install=install;m.base.install_new=create
 def public(port,values,readonly):
  assert gate.exists()==readonly;trace.append(('public',readonly))
  if readonly:
   if mode=='health':raise m.Refused('synthetic startup failure')
   if mode=='sql':state['sql']='newer externally written database'
   if mode=='data':business.write_bytes(b'newer externally written file')
  elif mode=='postcommit':raise m.Refused('synthetic final network failure')
 m.public_check=public;m.rel.status=lambda *args:trace.append(('previous-healthy',))
 try:result=m.publish(current,candidates,support,data,8080,'synthetic_db',71,timer,tools,'d'*64,backup,str(full));error=None
 except (m.Refused,OSError) as failure:result=None;error=str(failure)
 assert (full/'KEEP').read_bytes()==b'complete private backup' and timer=={'active':'active','enabled':'enabled'} and tools=={'core':'unchanged backup tool'}
 assert all((m.APP/name).read_bytes()==raw for name,raw in support.items())
 assert all(row[2]==m.SERVICE for row in trace if row[0]=='systemctl')
 if mode in ('success','postcommit'):
  assert not gate.exists() and state['active']=='active' and all((m.APP/name).read_bytes()==raw for name,raw in candidates.items())
  if mode=='success':assert result['status']=='COMP_TIME_IMPORT_RELEASE_OK' and not result['businessDataWritten'] and result['approvalModulesPreserved'] and (backup/'COMP_TIME_IMPORT_RELEASE_OK').is_file()
  else:assert error and (backup/'COMMITTED_NEEDS_ATTENTION').is_file() and not any(row[0]=='previous-healthy' for row in trace)
 elif mode in ('sql','data'):
  assert error and gate.exists() and state['active']=='inactive' and (backup/'ROLLBACK_NEEDS_ATTENTION').is_file()
  assert not any(row[0]=='previous-healthy' for row in trace)
 else:
  assert error and not gate.exists() and state['active']=='active' and any(row[0]=='previous-healthy' for row in trace)
  for name,raw in current.items():
   target=m.APP/name
   if raw is not None:assert target.read_bytes()==raw
   elif mode=='raced' and name==m.NEW[0]:assert target.read_bytes()==b'unknown raced source'
   else:assert not target.exists()
 assert business.read_bytes()==(b'newer externally written file' if mode=='data' else b'current runtime data')
 if mode=='sql':assert state['sql']=='newer externally written database'
 print(json.dumps({'ok':True,'error':error,'trace':trace}))
`;

test('compensatory import publishes exactly eight root-protected files and retains approval code, SQL and the daily backup installation', () => {
  const result = invoke("mode='success'\n" + transaction);
  assert.equal(result.ok, true); assert.equal(result.trace.filter(row => row[0] === 'installed').length, 8);
});

test('precommit code or startup failures restore only reviewed code and retain an unknown raced-in new module', () => {
  for (const mode of ['partial', 'health', 'raced']) assert.equal(invoke(`mode=${JSON.stringify(mode)}\n` + transaction).ok, true);
});

test('unexplained SQL or runtime changes retain their newer contents and keep the gate for administrator review', () => {
  for (const mode of ['sql', 'data']) assert.equal(invoke(`mode=${JSON.stringify(mode)}\n` + transaction).ok, true);
});

test('failure after opening writes never downgrades the import code or deletes its new module', () => {
  const result = invoke("mode='postcommit'\n" + transaction);
  assert.equal(result.ok, true); assert.match(result.error, /committed/);
});

test('publisher requires a fixed manifest digest and check/apply are exclusive before production access', () => {
  for (const args of [[], ['--source', '.'], ['--source', '.', '--expected-release-sha256', 'bad'], ['--source', '.', '--expected-release-sha256', 'a'.repeat(64), '--check', '--apply']]) {
    const result = spawnSync(python, [script, ...args], {encoding: 'utf8', timeout: 10000});
    assert.ifError(result.error); assert.equal(result.status, 2); assert.doesNotMatch(result.stderr, /Traceback|systemctl/);
  }
});
