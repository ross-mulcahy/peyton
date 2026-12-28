export function minutes(wh,load,efficiency){
 if(![wh,load,efficiency].every(n=>Number.isFinite(n)&&n>0)||efficiency>100)return null;
 return Math.floor(wh*efficiency*60/(load*100));
}
