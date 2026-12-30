'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const python = process.platform === 'win32' ? 'python' : 'python3';
const script = path.resolve(__dirname, '../deploy/apply-personnel-speed.py');
const bridge = `import importlib.util,json,sys
sys.dont_write_bytecode=True
s=importlib.util.spec_from_file_location('personnel_speed_release',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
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

test('personnel speed manifest accepts only the reviewed files, digests and unambiguous edits', () => {
  assert.deepEqual(invoke(fixture + `
root=pathlib.Path(m.__file__).parent.parent
manifest=m.load_release(root,m.rel.raw_hash((root/m.MANIFEST).read_bytes()))
assert len(manifest['files'])==10 and set(manifest['files'])==set(m.PATCHED)
for name,item in manifest['files'].items():
 if name not in ('login.html','index.html','server/auth-service.js','server/server.js'):
  content=(root/name).read_bytes()
  revisions={'js/employee-profile.js':('resume-skills-release.json',),
             'js/employees.js':('resume-skills-release.json','position-sync-release.json','add-positions-v2-release.json','add-positions-release.json'),
             'js/store.js':('remove-org-release.json',),
             'js/admin.js':('platform-name-release.json',)}
  # Reverse and replay each reviewed change before checking the original digest.
  for release in revisions.get(name,()):
   row=json.loads((root/'deploy'/release).read_bytes())['patched'][name]
   undo={'beforeSha256':row['afterSha256'],'afterSha256':row['beforeSha256'],
         'patches':[{'old':patch['new'],'new':patch['old']} for patch in reversed(row['patches'])]}
   previous=m.base.patch_source(content,undo)
   assert m.base.patch_source(previous,row)==content
   content=previous
  assert m.rel.canonical_hash(content)==item['afterSha256']
for key in ('server/config.json', 'server/data/private', '../../other'):
 modified=copy.deepcopy(manifest);modified['files'][key]=modified['files'].pop(m.CODE[0])
 try:m.validate_release(modified)
 except m.Refused:pass
 else:raise AssertionError('unsafe release path accepted')
try:m.base.patch_source(b'unknown-live-file',manifest['files'][m.PATCHED[0]])
except m.Refused:pass
else:raise AssertionError('unknown version accepted')
print(json.dumps({'ok':True}))`),{ok:true});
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
 m.rel.atomic_install=install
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
  if mode=='success':assert result['status']=='PERSONNEL_SPEED_RELEASE_OK' and not result['businessDataWritten'] and result['approvalModulesPreserved'] and (backup/'PERSONNEL_SPEED_RELEASE_OK').is_file()
  else:assert error and (backup/'COMMITTED_NEEDS_ATTENTION').is_file() and not any(row[0]=='previous-healthy' for row in trace)
 elif mode in ('sql','data'):
  assert error and gate.exists() and state['active']=='inactive' and (backup/'ROLLBACK_NEEDS_ATTENTION').is_file()
  assert not any(row[0]=='previous-healthy' for row in trace)
 else:
  assert error and not gate.exists() and state['active']=='active' and any(row[0]=='previous-healthy' for row in trace)
  for name,raw in current.items():
   target=m.APP/name
   if raw is not None:assert target.read_bytes()==raw
   else:assert not target.exists()
 assert business.read_bytes()==(b'newer externally written file' if mode=='data' else b'current runtime data')
 if mode=='sql':assert state['sql']=='newer externally written database'
 print(json.dumps({'ok':True,'error':error,'trace':trace}))
`;

test('personnel speed publishes exactly eleven root-protected files and retains approval code, SQL and the daily backup installation', () => {
  const result = invoke("mode='success'\n" + transaction);
  assert.equal(result.ok, true); assert.equal(result.trace.filter(row => row[0] === 'installed').length, 11);
});

test('precommit code or startup failures restore only reviewed code', () => {
  for (const mode of ['partial', 'health']) assert.equal(invoke(`mode=${JSON.stringify(mode)}\n` + transaction).ok, true);
});

test('unexplained SQL or runtime changes retain their newer contents and keep the gate for administrator review', () => {
  for (const mode of ['sql', 'data']) assert.equal(invoke(`mode=${JSON.stringify(mode)}\n` + transaction).ok, true);
});

test('failure after opening writes never downgrades the personnel code', () => {
  const result = invoke("mode='postcommit'\n" + transaction);
  assert.equal(result.ok, true); assert.match(result.error, /committed/);
});
