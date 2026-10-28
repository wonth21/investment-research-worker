#!/usr/bin/env node
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {configFromEnv} from './config.mjs';

const DEFAULT_SITE='https://investment-research-lab-chanhee.foggyolive2048.chatgpt.site';
const ROOT=fileURLToPath(new URL('../../',import.meta.url));

export async function promptValue(prompt,{hidden=false,input=process.stdin,output=process.stdout}={}){
 if(!input.isTTY)throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
 const muted=new Writable({write(_chunk,_encoding,done){done();}});
 const rl=createInterface({input,output:hidden?muted:output,terminal:true,historySize:0});
 const abort=new AbortController();
 const stop=()=>abort.abort();rl.once('SIGINT',stop);
 try{
  if(hidden)output.write(prompt);
  return await rl.question(hidden?'':prompt,{signal:abort.signal});
 }finally{rl.close();if(hidden)output.write('\n');}
}

/** Prepare only process memory. No credentials file or command-line argument. */
export async function localEnvironment({env=process.env,root=ROOT,ask=promptValue}={}){
 const site=env.SITE_URL||(await ask('Site URL (Enter = '+DEFAULT_SITE+'): ')).trim()||DEFAULT_SITE;
 const token=env.SITE_SERVICE_BEARER||await ask('Site 공식 서비스 접근값 (입력 숨김): ',{hidden:true});
 const key=env.OPENAI_API_KEY||await ask('OpenAI API key (입력 숨김, 무료 작업은 Enter): ',{hidden:true});
 const childEnv={...env,SITE_URL:site,SITE_SERVICE_BEARER:token,OPENAI_API_KEY:key,
  WORKER_STATE_PATH:env.WORKER_STATE_PATH||path.join(root,'resident-data','resident.sqlite'),
  WORKER_HEALTH_HOST:'127.0.0.1'};
 configFromEnv(childEnv);
 return childEnv;
}

export async function startLocal({env=process.env,args=process.argv.slice(2),ask=promptValue,
 spawnImpl=spawn,output=process.stdout}={}){
 if(args.length>1||args.some(arg=>!['--once','--check'].includes(arg)))throw new Error('CLI_ARGUMENTS_INVALID');
 try{await import('node:sqlite');}catch{throw new Error('NODE_22_13_OR_NEWER_REQUIRED');}
 const childEnv=await localEnvironment({env,ask});
 output.write('창을 열어 둔 동안 계속 실행합니다. 종료: Ctrl+C. 컴퓨터 절전·종료 시 작업도 멈춥니다.\n');
 output.write(childEnv.OPENAI_API_KEY?'AI는 Site의 모델·단가·비용·전송 승인 뒤에만 사용합니다.\n':'AI 키 없음: 무료 수집·가격 조회·저장된 근거의 결정적 보고서 갱신만 실행합니다.\n');
 const child=spawnImpl(process.execPath,[fileURLToPath(new URL('./main.mjs',import.meta.url)),...args],
  {cwd:ROOT,env:childEnv,stdio:'inherit',shell:false});
 delete childEnv.SITE_SERVICE_BEARER;delete childEnv.OPENAI_API_KEY;
 const terminate=()=>{if(!child.killed)child.kill('SIGTERM');};
 process.once('SIGINT',terminate);process.once('SIGTERM',terminate);
 try{return await new Promise((resolve,reject)=>{child.once('error',()=>reject(new Error('LOCAL_WORKER_START_FAILED')));child.once('exit',code=>resolve(code??1));});}
 finally{process.off('SIGINT',terminate);process.off('SIGTERM',terminate);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)startLocal().then(code=>{process.exitCode=code;}).catch(()=>{
 process.stderr.write('시작하지 못했습니다. Node.js 22.13 이상, 터미널 보안 입력, Site 주소·공식 접근값을 확인하세요.\n');process.exitCode=1;
});
