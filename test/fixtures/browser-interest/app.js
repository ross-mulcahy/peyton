const form=document.querySelector('#interest'),email=form.elements.email,error=document.querySelector('#email-error'),status=document.querySelector('#result'),button=form.querySelector('button');
let signups=0;
email.addEventListener('input',()=>{email.removeAttribute('aria-invalid');error.hidden=true;});
form.addEventListener('submit',async event=>{
 event.preventDefault();status.textContent='';
 if(!email.validity.valid){email.setAttribute('aria-invalid','true');error.textContent='Enter a valid email address.';error.hidden=false;email.focus();return;}
 error.hidden=true;email.removeAttribute('aria-invalid');button.disabled=true;
 try{
  const response=await fetch(form.action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:email.value})});
  if(response.status===409){status.textContent='This test address is already registered.';return;}
  if(!response.ok){status.textContent='Test registration could not be saved. Please try again.';return;}
  signups++;document.querySelector('[data-testid=counts]').textContent=`Test visits: 1 · Test signups: ${signups}`;
  const item=document.createElement('li');item.textContent=email.value;document.querySelector('[data-testid=signups]').append(item);
  status.textContent='Test interest registered. This is free and non-binding.';
 }catch{status.textContent='Test registration could not be saved. Please try again.';}finally{button.disabled=false;}
});
