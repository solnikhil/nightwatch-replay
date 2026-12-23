// Timing and equivalence re-check of the regex repairs in Umami draft PRs #2, #4, #5, #6 and #7.
// It runs copies of the old and new expressions taken from the PR diffs. Run: node recheck.cjs
const old={2:v=>v.replace(/\/+$/,''),4:b=>`/${b.replace(/^\/+|\/+$/g,'')}`,'5/6':k=>k.replace(/\d+$/,''),7:w=>/\.\d+$/.test(w)?w.replace(/\.\d+$/,''):w.replace(/\d+$/,'')};
const dig=k=>{let i=k.length-1;while(i>=0&&k[i]>='0'&&k[i]<='9')i--;return k.slice(0,i+1)};
const nw={2:v=>{let e=v.length;while(e>0&&v[e-1]==='/')e--;return v.slice(0,e)},4:b=>{let s=0;while(s<b.length&&b[s]==='/')s++;let e=b.length;while(e>s&&b[e-1]==='/')e--;return `/${b.slice(s,e)}`},'5/6':dig,7:w=>/\.\d+$/.test(w)?w.replace(/\.\d+$/,''):dig(w)};
const adv={2:n=>'/'.repeat(n)+'a',4:n=>'a'+'/'.repeat(n)+'a','5/6':n=>'0'.repeat(n)+'a',7:n=>'0'.repeat(n)+'a'};
const A='/a0.9\n_٣é';for(const k in old){let d=0;for(let i=0;i<300000;i++){let s='';for(let j=Math.random()*9|0;j>0;j--)s+=A[Math.random()*A.length|0];if(old[k](s)!==nw[k](s)){d++;if(d<3)console.log('DIFF',k,JSON.stringify(s))}}
const med=(f,n)=>{const s=adv[k](n),t=[];for(let i=0;i<7;i++){const a=performance.now();f(s);t.push(performance.now()-a)}return t.sort((a,b)=>a-b)[3]};
console.log('PR',k,'mismatches/300k:',d,[8000,32000].map(n=>`n=${n} old ${med(old[k],n).toFixed(2)}ms new ${med(nw[k],n).toFixed(4)}ms`).join(' | '))}
