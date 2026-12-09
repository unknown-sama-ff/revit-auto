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
async function discoverInstalledRevit(env){
  if(process.platform!=='win32'||!env.SystemRoot)return [];
  const reg=path.join(absoluteLocal(env.SystemRoot),'System32','reg.exe');
  const base='HKLM\\SOFTWARE\\Autodesk\\Revit';
  const args=['query',base,'/s','/reg:64'];
  try{
    const {stdout}=await run(reg,args,{timeout:3000,maxBuffer:512*1024,windowsHide:true});
    const found=[];
    let revitKey=false;
    for(const line of stdout.split(/\r?\n/u)){
      if(/^HKEY_LOCAL_MACHINE\\/i.test(line.trim()))revitKey=/\\(?:Autodesk )?Revit[ _-]*(?:20\d{2})(?:\\|$)/i.test(line.trim());
      if(!revitKey)continue;
      const m=/^\s*(?:InstallationLocation|InstallLocation|InstallPath|RevitContentPath|ContentPath|LibraryPath)\s+REG_SZ\s+(.+)$/i.exec(line);
      if(m&&path.isAbsolute(m[1].trim()))found.push(m[1].trim());
    }
    return [...new Set(found)].slice(0,24);
  }catch{return [];}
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
async function discover(projectPath,env,discoverInstalled){
  const roots=[];
  if(projectPath&&path.isAbsolute(projectPath)){
    const p=path.dirname(projectPath);
    roots.push(...await childDirs(p,n=>/^(?:famil(?:y|ies)(?:[-_ ].*)?|rfa|族库|族文件|revit[-_ ]?族库)$/iu.test(n)));
  }
  roots.push(...await discoverFromRevitIni(env));
  const installs=[...Object.entries(env).filter(([name])=>/^REVIT_20\d{2}_INSTALL_DIR$/i.test(name)).map(([,value])=>value),
    ...await discoverInstalled(env)].filter(Boolean);
  for(const p of new Set(installs)){
    const install=absoluteLocal(p), parent=path.dirname(install);
    if(path.basename(install).toLowerCase()==='libraries')roots.push(install);
    roots.push(path.join(install,'Libraries'),... (await childDirs(parent,n=>/^RVT[ _-]+20\d{2}$/i.test(n))).map(d=>path.join(d,'Libraries')));
  }
  for(const p of new Set([env.ProgramData,env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean))){
    const install=path.join(absoluteLocal(p),'Autodesk');
    for(const d of await childDirs(install,n=>/^(?:RVT|Revit)(?:[ _-]+\d{4})?$/iu.test(n)))roots.push(path.join(d,'Libraries'));
    roots.push(path.join(install,'Libraries'));
  }
  return roots;
}
function inferredCategory(relative){
  const text=fold(relative.replaceAll('_',' ').replaceAll('-',' '));
  for(const [cat,terms] of Object.entries(categoryTerms))if(terms.some(term=>text.includes(term)))return cat;
  return null;
}
export async function scanLocalFamilies({keywords=[],category,extraDirs=[],limit=30}={}, {projectPath,env=process.env,discoverInstalled=discoverInstalledRevit}={}){
  if(!Array.isArray(keywords)||keywords.length>8||keywords.some(v=>typeof v!=='string'||!v.trim()||v.length>80)||(!keywords.length&&!category))throw new TypeError('Provide one to eight non-empty keywords or a supported category.');
  if(category!==undefined&&!localFamilyCategories.includes(category))throw new TypeError('Unsupported inferred family category.');
  if(!Number.isInteger(limit)||limit<1||limit>100||!Array.isArray(extraDirs)||extraDirs.length>8)throw new TypeError('Scan limit is 1–100; extraDirs accepts at most 8 absolute local paths.');
  const explicit=extraDirs.map(absoluteLocal);
  for(const r of explicit)if(!(await safeStat(r)).isDirectory())throw new TypeError('Explicit scan root must be a real directory.');
  const seenRoots=new Set();
  const roots=[];
  for(const r of [...explicit,...await discover(projectPath,env,discoverInstalled)].map(absoluteLocal)){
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
