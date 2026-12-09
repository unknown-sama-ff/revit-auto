import path from 'node:path';
import {lstat,opendir,readFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const categoryTerms={
  duct_terminal:['duct terminal','grille','diffuser','风口','格栅','散流器'],
  duct_accessory:['duct accessory','damper','silencer','风阀','消声器'],
  pipe_accessory:['pipe accessory','valve','阀门','闸阀','蝶阀'],
  pipe_fitting:['pipe fitting','pipe elbow','管件'],
  mechanical_equipment:['mechanical equipment','fan','pump','风机','水泵'],
  electrical_fixture:['electrical fixture','插座','开关'],
  generic_model:['generic model','常规模型']
};
export const localFamilyCategories=Object.freeze(Object.keys(categoryTerms));
const maxEntries=6000, maxDepth=5;
const run=promisify(execFile);
const fold=s=>s.normalize('NFKC').toLowerCase();
function absoluteLocal(v){
  if(typeof v!=='string'||v.length>1024||!path.isAbsolute(v)||(process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(v))||v.includes('\0')||/^[/\\]{2}/.test(v)||v.split(/[/\\]/).some(k=>k==='..'||k==='.')||v.replace(/^[A-Za-z]:/,'').includes(':'))
    throw new TypeError('Use a fully qualified local directory without traversal, UNC or alternate data streams.');
  return path.resolve(v);
}
async function safeStat(v){
  const {root}=path.parse(v);
  let w=root, status=await lstat(root);
  for(const part of path.relative(root,v).split(path.sep).filter(Boolean)){
    if(status.isSymbolicLink()||!status.isDirectory())throw new TypeError('Symbolic links and junctions are not permitted.');
    w=path.join(w,part);status=await lstat(w);
  }
  if(status.isSymbolicLink())throw new TypeError('Symbolic links and junctions are not permitted.');
  return status;
}
async function childDirs(root, predicate){
  const result=[];
  try {
    if(!(await safeStat(root)).isDirectory())return result;
    let count=0;for await(const e of await opendir(root)){if(++count>256)break;if(e.isDirectory()&&!e.isSymbolicLink()&&predicate(e.name))result.push(path.join(root,e.name));}
  }catch(e){if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(e.code))throw e;}
  return result;
}
const registryKeys=[
  'HKLM\\SOFTWARE\\Autodesk\\Revit','HKLM\\SOFTWARE\\Autodesk\\Revit Content Libraries',
  'HKCU\\SOFTWARE\\Autodesk\\Revit'
];
export function parseRevitRegistry(stdout,env={}){
  const found=[];let allowed=false;
  for(const line of stdout.split(/\r?\n/u)){
    if(/^\s*HKEY_/i.test(line)){
      allowed=/^HKEY_(?:LOCAL_MACHINE|CURRENT_USER)\\SOFTWARE\\Autodesk\\Revit(?: Content Libraries)?(?:\\|$)/iu.test(line.trim());
      continue;
    }
    if(!allowed)continue;
    const m=/^\s*(InstallationLocation|InstallLocation|InstallPath|RevitContentPath|ContentPath|ContentLocation|LibraryPath)\s+(REG_SZ|REG_EXPAND_SZ)\s+(.+?)\s*$/iu.exec(line);
    if(!m)continue;
    const raw=m[2].toUpperCase()==='REG_EXPAND_SZ'?m[3].replace(/%([^%]+)%/gu,(_,key)=>Object.entries(env).find(([k])=>k.toLowerCase()===key.toLowerCase())?.[1]??'%'+key+'%'):m[3];
    try{
      if(raw.includes('%'))continue;
      found.push({path:absoluteLocal(raw.replace(/^"(.+)"$/u,'$1')),content:/content|library/i.test(m[1])});
    }catch{/* Invalid registry values are not candidate paths. */}
    if(found.length>=48)break;
  }
  return found;
}
async function discoverInstalledRevit(env){
  if(process.platform!=='win32'||!env.SystemRoot)return [];
  const reg=path.join(absoluteLocal(env.SystemRoot),'System32','reg.exe');
  const groups=await Promise.all(registryKeys.map(async key=>{
    try{
      const {stdout}=await run(reg,['query',key,'/s','/reg:64'],{timeout:3000,maxBuffer:512*1024,windowsHide:true});
      return parseRevitRegistry(stdout,env);
    }catch{return [];}
  }));
  return groups.flat();
}
async function discoverFromRevitIni(env){
  const appData=env.APPDATA||env.AppData;
  if(!appData)return [];
  let revitBase;
  try{revitBase=path.join(absoluteLocal(appData),'Autodesk','Revit');}catch{return [];}
  const versionDirs=(await childDirs(revitBase,n=>/^(?:Autodesk\s+)?Revit\s+20\d{2}$/iu.test(n)))
    .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true,sensitivity:'base'}));
  const found=[];
  for(const dir of versionDirs){
    const iniPath=path.join(dir,'Revit.ini');
    let text;
    try{
      const st=await safeStat(iniPath);
      if(!st.isFile()||st.size>2*1024*1024)continue;
      const buf=await readFile(iniPath);
      text=buf.length>=2&&buf[0]===0xff&&buf[1]===0xfe?buf.subarray(2).toString('utf16le'):buf.toString('utf8');
    }catch{continue;}
    for(const line of text.split(/\r?\n/u)){
      const m=/^\s*DataLibraryLocations\s*=\s*(.+)$/iu.exec(line);
      if(!m)continue;
      for(const part of m[1].split(',')){
        const eq=part.indexOf('=');
        const raw=(eq>=0?part.slice(eq+1):part).trim().replace(/^"(.*)"$/,'$1');
        if(!raw)continue;
        try{found.push(absoluteLocal(raw));}catch{}
      }
    }
  }
  return found;
}
const libraryName=n=>/^(?:libraries|content libraries|\u65cf\u5e93|\u65cf\u6587\u4ef6\u5e93)$/iu.test(n);
const versionDir=n=>/^(?:Autodesk[ _-]+)?(?:RVT|Revit)(?:[ _-]+\d{4})(?:[ _-]+(?:content(?: libraries)?|libraries))?$/iu.test(n);
function usableSeed(p){
  const v=absoluteLocal(p);
  if(v===path.parse(v).root)throw new TypeError('A volume root is not a library directory.');
  return v;
}
async function discover(projectPath,env,discoverInstalled,nativeLibraryPaths,revitInstallDirectory){
  const roots=[],anchors=new Set(),versions=new Set();
  function seed(raw,library=false){
    if(!raw)return;
    const p=usableSeed(raw),parent=path.dirname(p),drive=path.parse(p).root;
    if(library||libraryName(path.basename(p)))roots.push(p);
    if(versionDir(path.basename(p)))versions.add(p);
    if(parent!==drive)anchors.add(parent);
    for(let ancestor=p;ancestor!==drive;ancestor=path.dirname(ancestor)){
      if(/^autodesk$/iu.test(path.basename(ancestor)))anchors.add(ancestor);
    }
    anchors.add(path.join(drive,'Autodesk'));anchors.add(path.join(drive,'ProgramData','Autodesk'));
    if(!library){roots.push(path.join(p,'Libraries'));anchors.add(p);}
  }
  for(const p of nativeLibraryPaths.slice(0,64))seed(p,true);
  if(projectPath){
    let p;try{p=path.dirname(absoluteLocal(projectPath));}catch{/* Cloud or relative project path: do not scan. */}
    if(p&&p!==path.parse(p).root)roots.push(...await childDirs(p,n=>/^(?:famil(?:y|ies)(?:[-_ ].*)?|rfa|\u65cf\u5e93|\u65cf\u6587\u4ef6|revit[-_ ]?\u65cf\u5e93)$/iu.test(n)));
  }
  for(const p of (await discoverFromRevitIni(env)).slice(0,64))seed(p,true);
  seed(revitInstallDirectory);
  for(const [name,value] of Object.entries(env))if(/^REVIT_20\d{2}_INSTALL_DIR$/i.test(name))seed(value);
  for(const entry of (await discoverInstalled(env)).slice(0,144)){
    if(typeof entry==='string')seed(entry);else seed(entry.path,entry.content);
  }
  for(const p of [env.ProgramData,env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean))anchors.add(path.join(absoluteLocal(p),'Autodesk'));
  for(const p of [...anchors].slice(0,192)){
    roots.push(path.join(p,'Libraries'));
    for(const v of await childDirs(p,versionDir))versions.add(v);
  }
  for(const v of [...versions].slice(0,128)){
    roots.push(path.join(v,'Libraries'),...await childDirs(v,libraryName));
  }
  return roots;
}
function inferredCategory(relative){
  const text=fold(relative.replaceAll('_',' ').replaceAll('-',' '));
  for(const [cat,terms] of Object.entries(categoryTerms))if(terms.some(term=>text.includes(term)))return cat;
  return null;
}
export async function scanLocalFamilies({keywords=[],category,extraDirs=[],limit=30}={}, {projectPath,env=process.env,discoverInstalled=discoverInstalledRevit,nativeLibraryPaths=[],revitInstallDirectory}={}){
  if(!Array.isArray(keywords)||keywords.length>8||keywords.some(v=>typeof v!=='string'||!v.trim()||v.length>80)||(!keywords.length&&!category))throw new TypeError('Provide one to eight non-empty keywords or a supported category.');
  if(category!==undefined&&!localFamilyCategories.includes(category))throw new TypeError('Unsupported inferred family category.');
  if(!Number.isInteger(limit)||limit<1||limit>100||!Array.isArray(extraDirs)||extraDirs.length>8)throw new TypeError('Scan limit is 1–100; extraDirs accepts at most 8 absolute local paths.');
  const explicit=extraDirs.map(absoluteLocal);
  for(const r of explicit)if(!(await safeStat(r)).isDirectory())throw new TypeError('Explicit scan root must be a real directory.');
  const seenRoots=new Set();
  const roots=[];
  for(const r of [...explicit,...await discover(projectPath,env,discoverInstalled,nativeLibraryPaths,revitInstallDirectory)].map(absoluteLocal)){
    const key=process.platform==='win32'?r.toLowerCase():r;
    if(!seenRoots.has(key)){seenRoots.add(key);roots.push(r);}
  }
  const queue=[], matches=[], visited=new Set();let inspected=0,truncated=false, rootsScanned=0;
  for(const p of roots){
    try{if((await safeStat(p)).isDirectory()){queue.push({root:p,dir:p,depth:0});rootsScanned++;}}
    catch(e){if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(e.code))throw e;}
  }
  const terms=keywords.map(v=>fold(v.trim()));
  while(queue.length){
    if(inspected>=maxEntries||matches.length>=limit){truncated=true;break;}
    const {root,dir,depth}=queue.shift(),key=process.platform==='win32'?dir.toLowerCase():dir;
    if(visited.has(key))continue;visited.add(key);
    try{
      if(!(await safeStat(dir)).isDirectory())continue;
      for await(const e of await opendir(dir)){
        if(inspected>=maxEntries||matches.length>=limit){truncated=true;break;} inspected++;
        if(e.isSymbolicLink())continue;
        const p=path.join(dir,e.name), relative=path.relative(root,p);
        if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))continue;
        if(e.isDirectory()){if(depth<maxDepth)queue.push({root,dir:p,depth:depth+1});else truncated=true;}
        if(e.isFile()&&path.extname(e.name).toLowerCase()==='.rfa'&&terms.every(k=>fold(relative).includes(k))){
          const guess=inferredCategory(relative);if(category&&guess!==category)continue;
          const st=await safeStat(p);if(st.isFile())matches.push({path:p,fileName:e.name,sizeBytes:st.size,inferredCategory:guess});
        }
      }
    }catch(e){if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(e.code))throw e;}
  }
  return {matches,rootsScanned,inspected,truncated,inferredCategoriesOnly:true,readOnly:true};
}
