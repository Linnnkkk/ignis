import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
const file = 'packages/shim/src/fs/content-cache.js';
const load = async source => (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).ContentCache;
const Before = await load(execFileSync('git', ['show', `HEAD:${file}`], {encoding:'utf8'}));
const After = await load(readFileSync(file,'utf8'));
const median = values => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const measurements=[];
for (const count of [10000,50000]) {
  for (const retained of [0,100]) {
    const samples={before:[],after:[]}; const checks={};
    for(let round=0;round<5;round++) {
      for(const [name,Cache] of (round%2 ? [['after',After],['before',Before]] : [['before',Before],['after',After]])) {
        const cache=new Cache(count);let calls=0;
        cache.retainWhile(p=>{calls++;return Number(p)<retained;});
        for(let i=0;i<count;i++)cache.set(String(i),'x');
        const start=performance.now();
        for(let i=count;i<count+500;i++)cache.set(String(i),'x');
        samples[name].push(performance.now()-start);
        if(cache.currentBytes!==count || cache.size!==count)throw Error('budget mismatch');
        checks[name]=calls;
      }
    }
    measurements.push({scenario:'500 evicting inserts',entries:count,retained,beforeMs:median(samples.before),afterMs:median(samples.after),retentionChecks:checks,samples});
  }
}
// Isolate key enumeration allocation; same early-exit selection in both variants.
for(const count of [10000,100000]) {
 const entries=new Map(Array.from({length:count},(_,i)=>[String(i),null]));
 const samples={before:[],after:[]};
 for(let r=0;r<5;r++)for(const name of (r%2?['after','before']:['before','after'])) {
  const start=performance.now();let visits=0;
  for(let j=0;j<1000;j++){let found=0;for(const key of name==='before'?[...entries.keys()]:entries.keys()){visits++;if(++found===4)break;}}
  if(visits!==4000)throw Error('selection changed');samples[name].push(performance.now()-start);
 }
 measurements.push({scenario:'1000 early-four key selections',entries:count,beforeMs:median(samples.before),afterMs:median(samples.after),samples});
}
console.log(JSON.stringify({node:process.version,architecture:process.arch,baseline:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),rounds:5,measurements},null,2));
