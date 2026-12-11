import { existsSync, rmSync } from 'node:fs'
import { resolve, delimiter } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
const root=resolve(import.meta.dirname,'..')
const local=resolve(root,'work/toolchain')
const env={...process.env}
// quick-sharun's default anylinux.c URL moved. Keep the deployment shim in
// the same pinned mirror used by the CEF bundler instead of a rolling 404.
if(process.platform==='linux'&&!env.ANYLINUX_LIB_SOURCE)env.ANYLINUX_LIB_SOURCE='https://raw.githubusercontent.com/FabianLars/Anylinux-AppImages/3e280d1b2270fecfcb2c2c823b490c782ecf1277/useful-tools/lib/anylinux.c'
const args=process.argv.slice(2)
// ORBIT_DEV_PORT moves both Vite and Tauri to a different port. Match Vite's
// IPv4 bind address so localhost cannot resolve to another server on ::1.
if(args[0]==='dev'&&env.ORBIT_DEV_PORT){
  args.push('--config',JSON.stringify({build:{devUrl:`http://127.0.0.1:${env.ORBIT_DEV_PORT}`}}))
}
const nativeTools=env.ORBIT_NATIVE_TOOLS??resolve(root,'work/build-tools/bin')
const cmakeBin=process.platform==='win32'?'cmake.exe':'cmake'
if(existsSync(resolve(nativeTools,cmakeBin)))env.PATH=nativeTools+delimiter+(env.PATH??'')
const isMobile=args.includes('android')||args.includes('ios')
const androidIndex=args.indexOf('android')
const androidAction=androidIndex<0?undefined:args[androidIndex+1]
if(androidIndex>=0&&['build','dev'].includes(androidAction)&&!args.includes('--target'))args.push('--target','aarch64')
const syncAndroidIcons=()=>spawnSync(process.execPath,[resolve(root,'scripts/sync-android-icons.mjs')],{cwd:root,env,stdio:'inherit'})
if(androidIndex>=0&&syncAndroidIcons().status!==0)process.exit(1)
// Build commands already run build.beforeBuildCommand, which bundles Pi.
// Keep the explicit preparation for dev/info commands that do not run it.
const isBuild=args[0]==='build'||(androidIndex>=0&&androidAction==='build')
if(!isBuild){
  const bundle=spawnSync(process.execPath,[resolve(root,'scripts/bundle-pi.mjs')],{cwd:root,env,stdio:'inherit'})
  if(bundle.status!==0)process.exit(bundle.status??1)
}
if(!isMobile&&['dev','build'].includes(args[0])){
  const profile=args[0]==='dev'?'debug':'release'
  for(const name of ['browser-use','computer-use','node_modules','node-runtime','pi-computer-use','pi-runtime'])rmSync(resolve(root,'src-tauri/target',profile,'resources',name),{recursive:true,force:true})
  rmSync(resolve(root,'src-tauri/target',profile,'bundle'),{recursive:true,force:true})
}
// On macOS desktop builds, enable `ax-control` so Tauri's `cargo build --bins`
// builds both `orbit` and `ax_control` in one pass, letting `scripts/sync-worker.mjs`
// copy the freshly built worker instead of triggering a second full Cargo build.
let spawnArgs=args
if(!isMobile&&args[0]==='build'){
  const sepIndex=args.indexOf('--')
  const tauriArgs=sepIndex>=0?args.slice(0,sepIndex):[...args]
  const cargoArgs=sepIndex>=0?args.slice(sepIndex+1):[]
  let targetTriple=''
  for(let i=0;i<tauriArgs.length;i+=1){
    if((tauriArgs[i]==='--target'||tauriArgs[i]==='-t')&&tauriArgs[i+1]){
      targetTriple=tauriArgs[i+1]
      break
    }
    if(tauriArgs[i].startsWith('--target=')){
      targetTriple=tauriArgs[i].slice('--target='.length)
      break
    }
  }
  if(targetTriple)env.ORBIT_TARGET_TRIPLE=targetTriple
  if(process.platform==='darwin'){
    let mergedFeatures=false
    for(let i=0;i<tauriArgs.length;i+=1){
      if((tauriArgs[i]==='--features'||tauriArgs[i]==='-f')&&tauriArgs[i+1]){
        const list=tauriArgs[i+1].split(',').map(item=>item.trim()).filter(Boolean)
        if(!list.includes('ax-control'))tauriArgs[i+1]=[...list,'ax-control'].join(',')
        mergedFeatures=true
        break
      }
      if(tauriArgs[i].startsWith('--features=')){
        const list=tauriArgs[i].slice('--features='.length).split(',').map(item=>item.trim()).filter(Boolean)
        if(!list.includes('ax-control'))tauriArgs[i]=`--features=${[...list,'ax-control'].join(',')}`
        mergedFeatures=true
        break
      }
    }
    if(!mergedFeatures)tauriArgs.push('--features','ax-control')
    env.ORBIT_AX_CONTROL_PREBUILT='1'
  }
  spawnArgs=cargoArgs.length>0?[...tauriArgs,'--', ...cargoArgs]:tauriArgs
}
// Keep macOS signing ad-hoc: self-signing the large Orbit executable can hang
// securityd on CI runners, while ad-hoc signing is immediate and deterministic.
if(process.platform==='darwin'&&!isMobile&&args[0]==='build'&&!env.APPLE_SIGNING_IDENTITY&&!env.APPLE_CERTIFICATE){
  env.APPLE_SIGNING_IDENTITY='-'
  console.log('[tauri] macOS app uses fast ad-hoc signing')
}
const rustupBin=process.platform==='win32'?'cargo/bin/rustup.exe':'cargo/bin/rustup'
if(existsSync(resolve(local,rustupBin))){
  env.RUSTUP_HOME=resolve(local,'rustup')
  env.CARGO_HOME=resolve(local,'cargo')
  env.PATH=resolve(local,'cargo/bin')+delimiter+(env.PATH??'')
}
// Linux desktop stays on WebKitGTK (wry), so only macOS and Windows desktop use cli-cef.
const useStandardCli=isMobile||process.platform==='linux'
const child=spawn(process.execPath,[resolve(root,useStandardCli?'node_modules/@tauri-apps/cli/tauri.js':'node_modules/@tauri-apps/cli-cef/tauri.js'),...spawnArgs],{cwd:root,env,stdio:'inherit'})
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal))
child.on('exit',code=>{
  if(code===0&&androidAction==='init'&&syncAndroidIcons().status!==0){process.exitCode=1;return}
  process.exitCode=code??1
})
child.on('error',error=>{console.error(error.message);process.exitCode=1})
