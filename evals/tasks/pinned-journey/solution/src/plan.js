export function actions({journey,privateApp}) {
 const jobs=['build'];
 if(privateApp===true&&journey==='generate')jobs.push('author');
 jobs.push('test');
 if(typeof journey==='string'&&journey.length)jobs.push('verify');
 return jobs;
}
