// The heads' GLSL (the original astro3d.js, ported). One fragment
// shader ray-marches every head from a single signed-distance-field rig: the
// shared parts (shell or alien head, visor, face, status ring) and the
// swappable ones, picked by the uniform indexes uniforms.ts packs from
// data.ts's PARTS lists. The shapes are here; colours, choice and motion are
// data. Uniforms: see the comments beside each declaration. Ported unchanged
// but for two things: the ECG ticker is index 3 (TICKERS), and smoothstep is
// sstep, which is defined for descending edges.
/* eslint-disable */

export const VERTEX_SHADER = `#version 300 es
void main(){ vec2 v = vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2)); gl_Position = vec4(v*2.0-1.0, 0.0, 1.0); }`;

export const FRAGMENT_SHADER = `#version 300 es
precision highp float; precision highp int;
out vec4 fragColor;
uniform vec4 uTile; uniform float uT;
uniform ivec4 uA; // species, shape, visor, ears
uniform ivec4 uB; // antenna, crest, gear, decal
uniform ivec4 uC; // eyeStyle, eyeCount, mouth, alienTop
uniform ivec4 uD; // patch, spots, bubble, shine
uniform ivec4 uE; // exprFrom, exprTo, dataType, small(1)
uniform ivec4 uF; // face(0 eyes,1 blank), alien eye style, alien mouth, 0
uniform vec3 uR;  // head extents: half width, top, half depth
uniform vec3 uShell, uTint, uAcc, uSt, uEyeC;
uniform vec4 uPose;  // yaw pitch roll bob
uniform vec4 uPose2; // toward camera, scale, antenna sway, propeller angle
uniform vec4 uEye;   // openL openR lookX lookY
uniform vec4 uMix;   // exprMix glitch (unused) dataOn
uniform vec4 uRing;  // phase arcLen bright tube
uniform vec4 uFx;    // zz sparkle ripple smoke  (0..1 intensities)
uniform vec4 uFxT;   // zz sparkle ripple smoke  phases (0..1, from JS so a baked loop can close)
uniform vec4 uTick;  // data ticker: row 0 shift, row 1 shift, row 0 period, row 1 period (cells)
uniform vec3 uTick2; // ecg phase, glitch step, ripple life (1 = live: each ripple spans the cycle; less = a burst)
uniform int uLayer;  // 0 everything, 1 the head without screen-space effects, 2 only the effects (a baked loop's fx layer)
uniform float uGlow; // ring glow, under-light and visor tint brightness (the ring's own brightness live; steady in a baked loop)
uniform vec2 uCam;   // camera target y, half height (small heads frame tighter)

const vec3 INK = vec3(0.0075,0.0075,0.01);
// smoothstep, defined for descending edges too: GLSL ES leaves smoothstep(a, b, x)
// undefined when a >= b, and the heads use descending edges for most masks.
float sstep(float a, float b, float x){ float t=clamp((x-a)/(b-a),0.0,1.0); return t*t*(3.0-2.0*t); }
mat2 rot(float a){ float c=cos(a), s=sin(a); return mat2(c,-s,s,c); }
float hash1(float n){ return fract(sin(n*127.1)*43758.5453); }
float sdSph(vec3 p, float r){ return length(p)-r; }
float sdEll(vec3 p, vec3 r){ float k0=length(p/r); float k1=length(p/(r*r)); return k0*(k0-1.0)/max(k1,1e-4); }
float sdRBox(vec3 p, vec3 b, float r){ vec3 q=abs(p)-b+r; return length(max(q,0.0))+min(max(q.x,max(q.y,q.z)),0.0)-r; }
float sdCap(vec3 p, vec3 a, vec3 b, float r){ vec3 pa=p-a, ba=b-a; float h=clamp(dot(pa,ba)/dot(ba,ba),0.0,1.0); return length(pa-ba*h)-r; }
float sdCylX(vec3 p, float r, float h){ vec2 d=abs(vec2(length(p.yz),p.x))-vec2(r,h); return min(max(d.x,d.y),0.0)+length(max(d,0.0)); }
float smin(float a, float b, float k){ float h=clamp(0.5+0.5*(b-a)/k,0.0,1.0); return mix(b,a,h)-k*h*(1.0-h); }
float smax(float a, float b, float k){ return -smin(-a,-b,k); }
float sdBox2(vec2 p, vec2 b, vec4 r){ r.xy=(p.x>0.0)?r.xy:r.zw; r.x=(p.y>0.0)?r.x:r.y; vec2 q=abs(p)-b+r.x; return min(max(q.x,q.y),0.0)+length(max(q,0.0))-r.x; }
float ellD(vec2 q, vec2 r){ return (length(q/r)-1.0)*min(r.x,r.y); }
float sdSeg(vec2 p, vec2 a, vec2 b){ vec2 pa=p-a, ba=b-a; float h=clamp(dot(pa,ba)/dot(ba,ba),0.0,1.0); return length(pa-ba*h); }
float star4(vec2 p, float s){ p=abs(p)/s; return (pow(p.x,0.5)+pow(p.y,0.5)-1.0)*s*0.5; }
vec2 opU(vec2 a, vec2 b){ return a.x<b.x?a:b; }
// unsigned distance to an ellipse outline (a few Newton steps on the closest-point angle)
float ellLine(vec2 p, vec2 ab){
  p=abs(p);
  float w=atan(p.y*ab.x, p.x*ab.y);
  for(int i=0;i<5;i++){
    vec2 cs=vec2(cos(w),sin(w));
    vec2 u=ab*cs, v=ab*vec2(-cs.y,cs.x);
    w+=dot(p-u,v)/(dot(p-u,u)+dot(v,v));
  }
  return length(p-ab*vec2(cos(w),sin(w)));
}

// ---------- shells ----------
float shellD(vec3 p){
  int s=uA.y;
  if(s==0) return sdSph(p,1.0);
  if(s==1) return sdEll(p,vec3(0.9,1.1,0.95));
  if(s==2) return sdEll(p,vec3(1.15,0.9,1.0));
  if(s==3) return sdRBox(p,vec3(0.88,0.84,0.84),0.38);
  return smax(sdSph(p,1.0), -p.y-0.72, 0.14);
}
float alienD(vec3 p){
  int s=uA.y;
  if(s==0) return smin(sdEll(p-vec3(0.0,-0.18,0.0),vec3(0.95,0.82,0.8)), sdSph(p-vec3(0.0,0.5,0.0),0.6), 0.38);
  if(s==1) return sdSph(p,0.98);
  if(s==2) return smin(sdSph(p-vec3(-0.25,-0.12,0.0),0.8), sdSph(p-vec3(0.3,0.26,0.0),0.68), 0.42);
  if(s==3) return smin(sdSph(p-vec3(0.0,-0.22,0.0),0.86), sdCap(p,vec3(0.0,-0.2,0.0),vec3(0.0,1.12,0.0),0.04), 0.6);
  if(s==4) return sdRBox(p,vec3(0.82,0.92,0.74),0.42);
  if(s==5) return sdCap(p,vec3(0.0,-0.5,0.0),vec3(0.0,0.58,0.0),0.6);
  return sdEll(p,vec3(1.22,0.8,0.92));
}
float headD(vec3 p){ return uA.x==1 ? alienD(p) : shellD(p); }

float visorMask(vec2 q){
  int v=uA.z;
  if(v==0) return sdBox2(q-vec2(0.0,-0.02), vec2(0.74,0.52), vec4(0.26,0.48,0.26,0.48));
  if(v==1) return ellD(q-vec2(0.0,-0.02), vec2(0.74,0.6));
  if(v==2) return sdBox2(q-vec2(0.0,0.06), vec2(0.86,0.27), vec4(0.27));
  if(v==3) return ellD(q, vec2(0.5,0.7));
  if(v==4) return min(length(q-vec2(-0.38,0.06))-0.31, length(q-vec2(0.38,0.06))-0.31);
  return length(q-vec2(0.0,0.02))-0.5;
}

// ---------- parts ----------
float gLen=1.0;
vec2 antennaPart(vec3 p, int a, int rodMat){
  if(a==0) return vec2(1e9,0.0);
  vec3 q=p;
  if(a==2||a==7) q.x=abs(q.x);
  vec3 b=vec3(0.42*uR.x, 0.9*uR.y, 0.0);
  q-=b; q.xy=rot(uPose2.z)*q.xy;
  vec3 dir=normalize(vec3(0.3,1.0,0.0));
  vec2 r=vec2(1e9,0.0);
  float rm=float(rodMat);
  if(a==7){ r=opU(r,vec2(sdCap(q,vec3(0.0),dir*0.5*gLen,0.035),rm)); vec3 tq=q-dir*(0.5*gLen+0.12); vec2 tt=vec2(length(tq.xy)-0.1,tq.z); r=opU(r,vec2(length(tt)-0.035,5.0)); return r; }
  if(a==1||a==2){ r=opU(r,vec2(sdCap(q,vec3(0.0),dir*0.6*gLen,0.035),rm)); r=opU(r,vec2(sdSph(q-dir*(0.6*gLen+0.1),0.11),5.0)); }
  else if(a==3){ r=opU(r,vec2(sdCap(q,vec3(0.0),dir*0.3*gLen,0.06),rm)); r=opU(r,vec2(sdSph(q-dir*(0.3*gLen+0.12),0.15),5.0)); }
  else if(a==4){ r=opU(r,vec2(sdCap(q,vec3(0.0),dir*0.34,0.045),rm)); vec3 dq=q-dir*0.4; dq.xy=rot(-0.3)*dq.xy; r=opU(r,vec2(max(sdEll(dq,vec3(0.36,0.1,0.36)),-sdEll(dq-vec3(0.0,0.07,0.0),vec3(0.3,0.08,0.3))),1.0)); r=opU(r,vec2(sdCap(dq,vec3(0.0),vec3(0.0,0.2,0.0),0.025),9.0)); r=opU(r,vec2(sdSph(dq-vec3(0.0,0.22,0.0),0.065),5.0)); }
  else if(a==5){ r=opU(r,vec2(sdCap(q,vec3(0.0),vec3(0.0,0.78,0.0),0.03),rm)); r=opU(r,vec2(sdRBox(q-vec3(0.2,0.6,0.0),vec3(0.18,0.11,0.015),0.012),3.0)); r=opU(r,vec2(sdSph(q-vec3(0.0,0.8,0.0),0.07),5.0)); }
  else { // heart beacon
    r=opU(r,vec2(sdCap(q,vec3(0.0),dir*0.5,0.035),rm));
    vec3 h=(q-dir*0.72)/1.5; h.xy=rot(-0.3)*h.xy;
    float hd=smin(sdSph(h-vec3(-0.07,0.03,0.0),0.1), sdSph(h-vec3(0.07,0.03,0.0),0.1),0.04);
    hd=smin(hd, sdRBox(vec3(rot(0.785)*(h.xy+vec2(0.0,0.05)), h.z), vec3(0.085,0.085,0.06),0.035),0.05);
    hd*=1.5;
    r=opU(r,vec2(hd,11.0));
  }
  return r;
}

vec2 gearPart(vec3 p, float hd0){
  int g=uB.z;
  float hd = uA.x==1 ? sdEll(p,uR) : hd0;
  vec2 r=vec2(1e9,0.0);
  if(g==1){ // beanie
    float cap=smax(hd-0.06, 0.36*uR.y-p.y, 0.05);
    r=opU(r,vec2(cap,3.0));
    float band=smax(smax(hd-0.1, 0.3*uR.y-p.y, 0.03), p.y-0.5*uR.y, 0.03);
    r=opU(r,vec2(band, 8.0));
    r=opU(r,vec2(sdSph(p-vec3(0.0,uR.y+0.1,0.0),0.15),3.0));
  } else if(g==2){ // propeller
    r=opU(r,vec2(smax(hd-0.04, 0.72*uR.y-p.y, 0.04),3.0));
    r=opU(r,vec2(sdCap(p,vec3(0.0,uR.y,0.0),vec3(0.0,uR.y+0.3,0.0),0.03),9.0));
    vec3 q=p-vec3(0.0,uR.y+0.31,0.0); q.xz=rot(uPose2.w)*q.xz;
    r=opU(r,vec2(sdEll(q-vec3(0.25,0.0,0.0),vec3(0.25,0.03,0.08)),12.0));
    r=opU(r,vec2(sdEll(q+vec3(0.25,0.0,0.0),vec3(0.25,0.03,0.08)),13.0));
  } else if(g==3){ // cap
    r=opU(r,vec2(smax(hd-0.05, 0.45*uR.y-p.y, 0.05),3.0));
    vec3 q=p-vec3(0.0,0.47*uR.y,uR.z*0.8); q.yz=rot(-0.18)*q.yz;
    r=opU(r,vec2(sdEll(q,vec3(0.52,0.035,0.4)),8.0));
  } else if(g==4){ // bow
    vec3 c=vec3(-0.46*uR.x,0.86*uR.y,0.25);
    vec3 q=p-c;
    r=opU(r,vec2(min(sdEll(q-vec3(-0.16,0.03,0.0),vec3(0.17,0.12,0.07)), sdEll(q-vec3(0.16,0.03,0.0),vec3(0.17,0.12,0.07))),3.0));
    r=opU(r,vec2(sdSph(q-vec3(0.0,0.02,0.03),0.07),8.0));
  } else if(g==5){ // headset
    vec2 er=vec2(uR.x+0.09,uR.y+0.07); vec2 t=vec2((length(p.xy/er)-1.0)*min(er.x,er.y), p.z);
    r=opU(r,vec2(max(length(t)-0.045,-p.y),9.0));
    r=opU(r,vec2(sdCap(p,vec3(uR.x+0.06,-0.12,0.12),vec3(0.36,-0.66*uR.y,0.8*uR.z),0.032),9.0));
    r=opU(r,vec2(sdSph(p-vec3(0.36,-0.66*uR.y,0.8*uR.z),0.08),3.0));
    r=opU(r,vec2(sdRBox(p-vec3(uR.x+0.03,0.0,0.0),vec3(0.12,0.24,0.22),0.1),3.0));
  } else if(g==6){ // loupe
    vec3 c=vec3(0.34*uR.x,0.08,uR.z+0.1);
    vec3 q=p-c;
    vec2 t=vec2(length(q.xy)-0.22, q.z);
    r=opU(r,vec2(length(t)-0.035,9.0));
    r=opU(r,vec2(sdEll(q,vec3(0.2,0.2,0.015)),10.0));
    r=opU(r,vec2(sdCap(p,c+vec3(0.21,0.04,-0.02),vec3(uR.x,0.12,0.25),0.028),9.0));
  }
  return r;
}

vec2 mapHead(vec3 p){
  vec2 r;
  gLen=uE.w==1?0.6:1.0;
  if(uA.x==0){
    float sh=shellD(p);
    float m=visorMask(p.xy/uR.xy)*min(uR.x,uR.y);
    float carve=max(m,-p.z);
    r=vec2(smax(sh,-carve,0.03),1.0);
    r=opU(r,vec2(max(sh+0.055,carve),2.0));
    // ears
    vec3 q=vec3(abs(p.x),p.y,p.z);
    float ex=uR.x;
    int e=uA.w;
    if(e==0){ r=opU(r,vec2(sdRBox(q-vec3(ex-0.02,0.0,0.0),vec3(0.12,0.3,0.22),0.1),1.0)); r=opU(r,vec2(sdRBox(q-vec3(ex+0.09,0.0,0.0),vec3(0.03,0.19,0.12),0.03),4.0)); }
    else if(e==1) r=opU(r,vec2(sdCylX(q-vec3(ex,0.0,0.0),0.25,0.08)-0.025,3.0));
    else if(e==2) r=opU(r,vec2(sdRBox(q-vec3(ex,0.0,0.0),vec3(0.13,0.2,0.2),0.05),3.0));
    else if(e==3){ r=opU(r,vec2(sdCap(q,vec3(ex-0.05,0.0,0.0),vec3(ex+0.28,0.0,0.0),0.045),9.0)); r=opU(r,vec2(sdSph(q-vec3(ex+0.36,0.0,0.0),0.13),3.0)); }
    else if(e==4){ r=opU(r,vec2(sdRBox(q-vec3(ex+0.02,0.0,0.0),vec3(0.14,0.3,0.26),0.12),3.0)); vec2 t=vec2(length(p.xy)-(ex+0.12),p.z); r=opU(r,vec2(max(length(t)-0.06,-p.y),3.0)); }
    // crest
    int c=uB.y;
    float offV=max(m-0.07,-p.z);
    if(c==1) r=opU(r,vec2(max(smax(smax(sh-0.05,abs(p.x)-0.05,0.04),0.3*uR.y-p.y,0.03),-offV),1.0));
    else if(c==4) r=opU(r,vec2(max(smax(smax(sh-0.045,abs(abs(p.x)-0.2)-0.045,0.04),0.3*uR.y-p.y,0.03),-offV),1.0));
    else if(c==2){ float fin=smax(smax(sdEll(p-vec3(0.0,0.08,-0.1),vec3(uR.x*0.2,uR.y*1.14,uR.z*0.98)),abs(p.x)-0.075,0.05),0.42*uR.y-p.y,0.05); r=opU(r,vec2(max(fin,-offV),3.0)); }
    r=opU(r,antennaPart(p,uB.x,9));
    r=opU(r,gearPart(p,sh));
  } else {
    float hd=alienD(p);
    int t=(uB.z>=1&&uB.z<=3)?0:uC.w;
    if(t==4){ vec3 q=vec3(abs(p.x),p.y,p.z); hd=smin(hd,sdSph(q-vec3(0.36*uR.x,0.92*uR.y,0.0),0.15),0.12); }
    if(t==5){ vec3 q=vec3(abs(p.x),p.y,p.z); vec3 f=q-vec3(uR.x*0.98,0.05,-0.05); f.xy=rot(-0.5)*f.xy; hd=smin(hd,sdEll(f,vec3(0.3,0.15,0.05)),0.08); }
    r=vec2(hd,7.0);
    int a = t==1?1:(t==2?2:(t==3?7:0));
    gLen = uD.z==1 ? 0.55 : gLen;
    r=opU(r,antennaPart(p,a,7));
    r=opU(r,gearPart(p,hd));
  }
  return r;
}

vec3 toLocal(vec3 p){
  p.y-=uPose.w; p.z-=uPose2.x;
  p/=uPose2.y;
  p.xz=rot(uPose.x)*p.xz;
  p.yz=rot(uPose.y)*p.yz;
  p.xy=rot(uPose.z)*p.xy;
  return p;
}
float ringD(vec3 pw){
  vec3 c=vec3(0.0,-1.3+uPose.w*0.6,0.0);
  vec3 q=pw-c;
  vec2 t=vec2(length(q.xz)-0.8,q.y);
  return length(t)-uRing.w;
}
float gRingMin;
vec2 map(vec3 pw){
  vec3 p=toLocal(pw);
  vec2 h=mapHead(p);
  h.x*=uPose2.y*0.9;
  float rd=ringD(pw);
  gRingMin=min(gRingMin,rd);
  return opU(h,vec2(rd,6.0));
}
vec3 calcNormal(vec3 p){
  const vec2 k=vec2(1.0,-1.0); float e=0.0015;
  return normalize(k.xyy*map(p+k.xyy*e).x + k.yyx*map(p+k.yyx*e).x + k.yxy*map(p+k.yxy*e).x + k.xxx*map(p+k.xxx*e).x);
}

// ---------- faces (shared expression rig) ----------
float eyeBase(vec2 q, int st, float s, float open){
  float o=max(open,0.07);
  vec2 k=vec2(q.x,q.y/o);
  float d;
  if(st==1) d=ellD(k,vec2(0.75*s,1.15*s));
  else if(st==2) d=sdBox2(k,vec2(1.15*s,0.52*s),vec4(0.52*s));
  else if(st==3) d=sdBox2(k,vec2(0.85*s),vec4(0.25*s));
  else if(st==5){ d=abs(length(k-vec2(0.0,-0.55*s))-1.0*s)-0.28*s; d=max(d,-(k.y+0.05*s)); }
  else d=length(k)-s;
  return d*mix(1.0,o,0.6);
}
float eyeExpr(vec2 q, int ex, int st, float s, float open){
  if(ex==0) return eyeBase(q,st,s,open);
  if(ex==5) return eyeBase(q,st,s,open*0.68);
  if(ex==1){ float d=abs(length(q-vec2(0.0,0.95*s))-1.25*s)-0.24*s; return max(d,q.y-0.2*s); }
  if(ex==2) return eyeBase(q,st,s*1.26,open);
  if(ex==3){ float d=abs(length(q-vec2(0.0,-0.95*s))-1.2*s)-0.26*s; return max(d,-q.y-0.15*s); }
  float a=sdSeg(q,vec2(-0.72*s,-0.72*s),vec2(0.72*s,0.72*s));
  float b=sdSeg(q,vec2(-0.72*s,0.72*s),vec2(0.72*s,-0.72*s));
  return min(a,b)-0.24*s;
}
float eyeMorph(vec2 q, int st, float s, float open){
  float a=eyeExpr(q,uE.x,st,s,open), b=eyeExpr(q,uE.y,st,s,open);
  return mix(a,b,uMix.x);
}
float exprW(int ex){ return (uE.x==ex?1.0-uMix.x:0.0)+(uE.y==ex?uMix.x:0.0); }

// LED face on the visor: returns emissive amount (x) and halo (y)
vec2 ledFace(vec2 qf, float px){
  if(uF.x==1) return vec2(0.0);
  int v=uA.z;
  float sp = v==4?0.38:(v==3||v==5?0.2:(v==2?0.34:0.3));
  float ey = v==4?0.06:(v==2?0.06:0.04);
  float s = v==2?0.12:(v==4?0.13:(v==5?0.1:0.115));
  if(uE.w==1) s*=1.25;
  vec2 look=uEye.zw*vec2(0.07,0.045);
  if(uMix.y>0.0){ float band=floor(qf.y*12.0)+uTick2.y; qf.x+=uMix.y*(hash1(band)-0.5)*0.16; }
  vec2 l=qf-vec2(-sp,ey)-look, r=qf-vec2(sp,ey)-look;
  int st=uC.x;
  float d;
  if(st==4 && (exprW(0)+exprW(5)+exprW(2))>0.5){
    float o=max(min(uEye.x,uEye.y),0.07)*(exprW(5)>0.5?0.68:1.0);
    float ws=exprW(2)>0.5?1.3:1.0;
    vec2 c=qf-vec2(0.0,ey)-look;
    d=sdBox2(vec2(c.x,c.y/o),vec2(sp+s*ws,0.55*s*ws),vec4(0.55*s*ws))*mix(1.0,o,0.6);
  } else d=min(eyeMorph(l,st,s,uEye.x), eyeMorph(r,st,s,uEye.y));
  // mouth (hidden while the data ticker runs)
  if(uC.z>0 && uMix.w<0.5 && v!=4){
    vec2 m=qf-vec2(0.0,ey-0.33)-look*0.6;
    float md=1e9;
    if(uC.z==1){ md=abs(length(m-vec2(0.0,0.16))-0.17)-0.025; md=max(md,m.y-0.06); }
    else if(uC.z==2){ md=max(length(m-vec2(0.0,0.05))-0.15, m.y-0.05); }
    else md=length(m)-0.055;
    if(exprW(4)>0.5) md=sdSeg(m,vec2(-0.1,0.0),vec2(0.1,0.0))-0.022;
    d=min(d,md);
  }
  float e=1.0-sstep(-px,px,d);
  float halo=exp(-max(d,0.0)*18.0)*0.35;
  // working: scrolling data under the eyes
  if(uMix.w>0.5 && uE.w==0){
    float y0=ey-0.25, y1=ey-0.43;
    if(qf.y<y0 && qf.y>y1){
      float rows=2.0; float fy=(y0-qf.y)/(y0-y1)*rows; float row=floor(fy); float fr=fract(fy);
      float x=qf.x*7.0+(row<0.5?uTick.x:uTick.y);
      float cell=mod(floor(x),row<0.5?uTick.z:uTick.w); float fx=fract(x);
      float on=step(0.5,hash1(cell*3.1+row*17.0));
      float len=0.45+0.5*hash1(cell+row*9.0);
      float rh=(y0-y1)/rows, pr=rh*0.24;
      vec2 pl=vec2((fx-len*0.5)/7.0, (fr-0.5)*rh);
      float pd=length(vec2(max(abs(pl.x)-max(len*0.5/7.0-pr,0.0),0.0), pl.y))-pr;
      float bar=on*sstep(px,-px,pd);
      if(uE.z==3){ // ecg
        float xx=fract(qf.x*1.6+uTick2.x);
        float yy=(qf.y-(y0+y1)*0.5)/(y0-y1)*2.0;
        float f=0.0; if(xx>0.55&&xx<0.6) f=-0.5; else if(xx>0.6&&xx<0.66) f=1.6; else if(xx>0.66&&xx<0.71) f=-1.0;
        bar=sstep(0.22,0.08,abs(yy-f*0.5));
      }
      e=max(e,bar*0.55);
    }
  }
  return vec2(e,halo);
}
vec3 dataColour(vec2 qf){
  if(uE.z==1){ float c=hash1(mod(floor(qf.x*7.0+uTick.x),uTick.z)*5.3+floor(qf.y*20.0)); return c<0.45?vec3(0.25,0.85,0.35):(c<0.8?vec3(1.0,0.35,0.3):vec3(0.6)); }
  if(uE.z==2) return mod(floor(qf.y*12.0),2.0)<1.0?uEyeC:uAcc;
  return uEyeC;
}

// alien eyes painted on the skin: returns colour+coverage
vec4 alienEyeOne(vec2 q, int ex, float s, float open, vec2 look, vec3 skin){
  vec4 o=vec4(0.0);
  if(ex==0||ex==2||ex==5){
    float big = ex==2?1.15:1.0;
    float sc=length(q)-s*big;
    float lid = ex==5 ? s*(2.0*min(open,0.74)-1.0) : s*big*(2.0*open-1.0);
    float cov=sstep(0.012,-0.012,sc);
    if(cov<=0.0) return o;
    vec3 col=vec3(1.0);
    vec2 pq=q-look*s*0.32;
    float pr=s*big*(uF.y==1?0.42:0.64);
    float pd=length(pq)-pr;
    if(uF.y==2){ float ring=abs(length(pq)-pr*0.75)-pr*0.28; col=mix(col,uAcc,sstep(0.01,-0.01,length(pq)-pr)); col=mix(col,INK,sstep(0.01,-0.01,length(pq)-pr*0.42)); }
    else col=mix(col,INK,sstep(0.01,-0.01,pd));
    if(uF.y==0){ float sd=star4(pq,pr*0.6); col=mix(col,uEyeC*1.1+0.15,sstep(0.008,-0.008,sd)); }
    col=mix(col,vec3(1.0),sstep(0.01,-0.01,length(pq-vec2(-pr*0.38,pr*0.4))-pr*0.16)*float(uF.y!=0));
    // rim line + lid
    col=mix(col,INK,sstep(0.012,0.0,abs(sc)-s*0.06));
    float lidc=sstep(-0.01,0.01,q.y-lid);
    col=mix(col,skin,lidc);
    col=mix(col,INK,sstep(0.016,0.0,abs(q.y-lid)-s*0.05)*sstep(0.0,-0.02,sc)*float(open<0.98||ex==5));
    return vec4(col,cov);
  }
  float d=eyeExpr(q,ex,0,s*0.9,1.0);
  return vec4(INK, sstep(0.012,-0.012,d));
}
vec3 alienFace(vec3 p, vec3 base){
  int n=uC.y;
  float s = n==1?0.32:(n==2?0.23:0.17);
  float fy = 0.14 + (uA.y==6?-0.12:(uA.y==3?-0.05:0.0));
  vec2 c[3];
  if(n==1){ c[0]=vec2(-0.04,fy); }
  else if(n==2){ c[0]=vec2(-0.27,fy); c[1]=vec2(0.27,fy); }
  else { c[0]=vec2(-0.4,fy-0.04); c[1]=vec2(0.0,fy+0.2); c[2]=vec2(0.4,fy-0.04); }
  vec2 look=uEye.zw;
  vec3 col=base;
  if(uD.y==1){ vec2 q=vec2(abs(p.x)-0.45,p.y-(fy-0.28)); col=mix(col,vec3(1.0,0.55,0.7),0.55*sstep(0.02,-0.02,ellD(q,vec2(0.13,0.07)))); }
  for(int i=0;i<3;i++){
    if(i>=n) break;
    vec2 q=p.xy-c[i];
    float op = (n==2&&i==1)?uEye.y:uEye.x;
    vec4 a=alienEyeOne(q,uE.x,s,op,look,base), b=alienEyeOne(q,uE.y,s,op,look,base);
    vec4 e=mix(a,b,uMix.x);
    col=mix(col,e.rgb,e.a);
  }
  // mouth
  float my = fy - s*(n==3?1.2:1.15) - 0.13;
  vec2 m=p.xy-vec2(n==1?0.06:0.0,my);
  float md;
  if(uF.z==1){ md=max(length(m-vec2(0.0,0.07))-0.17,m.y-0.07); col=mix(col,INK,sstep(0.01,-0.01,md)); }
  else if(uF.z==2){ md=length(m)-0.07; col=mix(col,INK,sstep(0.01,-0.01,md)); }
  else { md=abs(length(m-vec2(0.0,0.19))-0.2)-0.028; md=max(md,m.y-0.05); col=mix(col,INK,sstep(0.01,-0.01,md));
    if(uF.z==3){ float td=length((m-vec2(0.04,-0.045))/vec2(1.0,1.3))-0.065; col=mix(col,vec3(1.0,0.45,0.6),sstep(0.01,-0.01,max(td,-(m.y+0.005)))); } }
  return col;
}

vec3 envRefl(vec3 r){
  float sky=sstep(-0.3,0.9,r.y);
  vec3 c=mix(vec3(0.015),vec3(0.13,0.14,0.18),sky);
  c+=vec3(0.22,0.24,0.3)*sstep(0.2,1.0,r.y)*sstep(0.6,-0.4,r.x);
  return c;
}
// the visor's highlight: a flat, stylised shape in visor space, so it reads the same at every size
vec2 visorExt(){
  int v=uA.z;
  if(v==0) return vec2(0.74,0.5); if(v==1) return vec2(0.74,0.6); if(v==2) return vec2(0.86,0.27);
  if(v==3) return vec2(0.5,0.7); if(v==4) return vec2(0.31,0.31); return vec2(0.5,0.5);
}
float shineMask(vec2 qf, float px){
  vec2 ext=visorExt();
  vec2 q=qf;
  if(uA.z==4) q.x=q.x<0.0?q.x+0.38:q.x-0.38;
  if(uA.z==4) q.y-=0.06;
  vec2 c=vec2(-0.6*ext.x, 0.5*ext.y);
  float k=min(ext.x,ext.y);
  int sh=uD.w;
  float d=1e9;
  vec2 a=rot(-0.62)*(q-c);
  if(sh==0||sh==1) d=sdBox2(a,vec2(k*0.085,k*0.3),vec4(k*0.085));
  if(sh==1){ vec2 b=rot(-0.62)*(q-c-vec2(k*0.2,-k*0.14)); d=min(d,sdBox2(b,vec2(k*0.05,k*0.12),vec4(k*0.05))); }
  if(sh==2){ d=star4(q-c,k*0.22); d=min(d,length(q-c-vec2(k*0.3,-k*0.06))-k*0.045); }
  if(sh==3){ d=sdBox2(a,vec2(k*0.06,k*0.18),vec4(k*0.06));
    d=min(d,length(q-vec2(0.52*ext.x,0.4*ext.y))-k*0.04); d=min(d,length(q-vec2(0.38*ext.x,0.62*ext.y))-k*0.025); d=min(d,length(q-vec2(-0.2*ext.x,0.7*ext.y))-k*0.03); }
  return sstep(px,-px,d);
}

vec3 albedo(int m, vec3 p){
  if(m==1){
    vec3 c=uShell;
    if(uB.y==3 && abs(p.x)<0.11 && p.y>0.2*uR.y && !(p.z>0.0 && visorMask(p.xy/uR.xy)<0.07)) c=uAcc;
    if(uB.w==1){ float k=p.x*0.7+p.y; if(p.x<-0.35*uR.x && (fract(k*3.2)<0.42)) c=uAcc; }
    if(uB.w==2 && p.y>0.5*uR.y+0.1*p.z) c=mix(uAcc,uShell,0.15);
    if(uB.w==3){ vec2 q=vec2(atan(p.z,p.x)*1.6,p.y*2.2); vec2 g=fract(q*1.25)-0.5; if(length(g)<0.15) c=uAcc; }
    if(uD.x==1){ vec3 pc=vec3(-0.55*uR.x,0.62*uR.y,0.5); if(length(p-pc*normalize(pc)*length(pc)/length(pc))<0.17) c=uAcc; }
    return c;
  }
  if(m==3) return uAcc;
  if(m==4) return mix(uShell,vec3(0.25),0.55);
  if(m==7){
    vec3 c=uShell;
    if(uD.y==2 && p.y>uR.y-0.45){ if(fract(p.y*5.5)<0.45) c=mix(c,uAcc,0.8); }
    if(uD.y==3){ float a=length(p.xy-vec2(0.55,-0.45)); float b=length(p.xy-vec2(-0.6,0.35)); if(a<0.2||b<0.14||length(p.xy-vec2(-0.25,0.75))<0.1) c=mix(c,uAcc,0.7); }
    return c;
  }
  if(m==8) return uAcc*0.62;
  if(m==9) return vec3(0.5,0.53,0.58);
  if(m==10) return vec3(0.7,0.9,1.0);
  if(m==11) return vec3(1.0,0.38,0.62);
  if(m==12) return vec3(0.15,0.75,0.95);
  if(m==13) return vec3(1.0,0.35,0.65);
  return vec3(1.0);
}

// screen-space status effects, shared by every head
vec4 fxFront(vec2 uv, float px){
  vec4 o=vec4(0.0);
  if(uFx.x>0.0){ // zzz
    for(int i=0;i<3;i++){
      float f=fract(uFxT.x+float(i)/3.0);
      vec2 c=vec2(0.48+f*0.28, 0.36+f*0.48);
      float s=0.07+f*0.07;
      vec2 q=(uv-c)/s;
      float d=min(min(sdSeg(q,vec2(-0.5,0.5),vec2(0.5,0.5)),sdSeg(q,vec2(0.5,0.5),vec2(-0.5,-0.5))),sdSeg(q,vec2(-0.5,-0.5),vec2(0.5,-0.5)))-0.13;
      d*=s;
      float a=sstep(px,-px,d)*sstep(0.0,0.15,f)*sstep(1.0,0.6,f)*uFx.x;
      float ol=sstep(px,-px,d-px*2.2)*a;
      o.rgb=mix(o.rgb,vec3(0.02,0.025,0.04),ol*(1.0-o.a)); o.a=max(o.a,ol);
      o.rgb=mix(o.rgb,vec3(0.5,0.58,0.78),a);
    }
  }
  if(uFx.y>0.0){ // sparkles
    for(int i=0;i<4;i++){
      float fi=float(i);
      vec2 c=vec2(i==0?-0.72:(i==1?0.74:(i==2?0.62:-0.6)), i==0?0.55:(i==1?0.5:(i==2?-0.5:-0.42)));
      float ph=fract(uFxT.y+fi*0.27);
      float s=0.11*sin(ph*3.14159)*(i<2?1.0:0.7);
      vec2 q=rot(ph*1.6)*(uv-c);
      float d=star4(q,max(s,0.001));
      float a=sstep(px,-px,d)*uFx.y*step(0.002,s);
      vec3 col= i==1? uSt*1.1 : (i==2? vec3(1.0,0.75,0.08) : vec3(1.0,0.55,0.03));
      o.rgb=mix(o.rgb,col,a); o.a=max(o.a,a);
    }
  }
  if(uFx.w>0.0){ // smoke puffs
    for(int i=0;i<3;i++){
      float f=fract(uFxT.w+float(i)*0.33);
      vec2 c=vec2(-0.55-f*0.18+float(i)*0.05, 0.25+f*0.52);
      float d=length(uv-c)-(0.05+f*0.09);
      float a=sstep(px,-px,d)*sstep(0.0,0.12,f)*sstep(1.0,0.5,f)*0.85*uFx.w;
      o.rgb=mix(o.rgb,vec3(0.3,0.32,0.36),a); o.a=max(o.a,a);
    }
  }
  return o;
}
vec4 fxBack(vec2 uv, float px){
  vec4 o=vec4(0.0);
  if(uFx.z>0.0){ // ripples: the tap on the glass
    for(int i=0;i<2;i++){
      float f=uTick2.z>=1.0?fract(uFxT.z+float(i)*0.12):(uFxT.z-float(i)*0.12)/uTick2.z;
      if(f<0.0||f>1.0) continue;
      float rr=0.5+f*0.36;
      float d=abs(length((uv-vec2(0.0,0.12))*vec2(1.0,1.08))-rr)-0.012-0.01*(1.0-f);
      float a=sstep(px,-px,d)*(1.0-f)*sstep(0.0,0.06,f)*uFx.z;
      o.rgb=mix(o.rgb,uSt*1.15,a); o.a=max(o.a,a*0.9);
    }
  }
  return o;
}

void main(){
  vec2 uv=((gl_FragCoord.xy-uTile.xy)/uTile.zw)*2.0-1.0;
  float px=2.0/uTile.w;
  vec3 ta=vec3(0.0,uCam.x,0.0);
  float el=0.17;
  vec3 ro=ta+vec3(0.0,sin(el),cos(el))*9.0;
  vec3 cw=normalize(ta-ro), cu=normalize(cross(cw,vec3(0.0,1.0,0.0))), cv=cross(cu,cw);
  float hs=uCam.y/9.0;
  vec3 rd=normalize(cw+uv.x*hs*cu+uv.y*hs*cv);
  // bounding sphere
  vec3 bc=vec3(0.0,0.2+uPose.w,uPose2.x); float br=2.05*max(uPose2.y,1.0);
  vec3 oc=ro-bc; float b=dot(oc,rd); float c=dot(oc,oc)-br*br; float h=b*b-c;
  vec4 back=fxBack(uv,px);
  vec4 front=fxFront(uv,px);
  float fxWin=sstep(1.0,0.9,abs(uv.x))*sstep(1.0,0.9,abs(uv.y));
  back*=fxWin; front*=fxWin;
  if(uLayer==1){ back=vec4(0.0); front=vec4(0.0); }
  if(uLayer==2){
    vec3 fc=back.rgb*back.a; float fa=back.a;
    fc=fc*(1.0-front.a)+front.rgb*front.a; fa=fa+front.a*(1.0-fa);
    vec3 fo=fa>0.0?fc/fa:vec3(0.0); fo=fo/(1.0+0.12*fo); fo=pow(clamp(fo,0.0,1.0),vec3(1.0/2.2));
    fragColor=vec4(fo*fa,fa); return;
  }
  vec3 col=vec3(0.0); float alpha=0.0;
  gRingMin=1e9;
  float tHit=-1.0; float matId=0.0;
  float minRatio=1e9;
  if(h>0.0){
    float t=max(-b-sqrt(h),0.0), tmax=-b+sqrt(h);
    int maxS = uE.w==1?48:88;
    for(int i=0;i<88;i++){
      if(i>=maxS) break;
      vec2 res=map(ro+rd*t);
      float thr=0.0006*t;
      if(res.x<thr){ tHit=t; matId=res.y; break; }
      minRatio=min(minRatio,res.x/(t*hs*px));
      t+=res.x*0.92;
      if(t>tmax) break;
    }
  }
  float ringGlow;
  {
    float se=sin(el), ce=cos(el);
    float yc=-1.3+uPose.w*0.6-ta.y;
    float ds=9.0-se*yc, df=ds-0.8*ce, db=ds+0.8*ce;
    float yf=(yc*ce-0.8*se)/(df*hs), yb=(yc*ce+0.8*se)/(db*hs);
    vec2 ec=vec2(0.0,(yf+yb)*0.5), er=vec2(0.8/(ds*hs), abs(yb-yf)*0.5);
    float d2=ellLine(uv-ec,er)*ds*hs-uRing.w;
    // fade to nothing well inside the tile, so a glow never meets the sprite's edge
    float win=sstep(1.0,0.8,abs(uv.x))*sstep(1.0,0.8,abs(uv.y));
    ringGlow=exp(-max(d2,0.0)*(uE.w==1?14.0:22.0))*uGlow*win;
  }
  if(tHit>0.0){
    vec3 pw=ro+rd*tHit;
    vec3 n=calcNormal(pw);
    vec3 p=toLocal(pw);
    int m=int(matId+0.5);
    vec3 L1=normalize(vec3(-0.55,0.75,0.65)), L2=normalize(vec3(0.75,0.15,0.45));
    float wrap=clamp((dot(n,L1)+0.4)/1.4,0.0,1.0);
    float fil=clamp(dot(n,L2),0.0,1.0);
    float fre=pow(1.0-clamp(dot(n,-rd),0.0,1.0),3.0);
    vec3 hv=normalize(L1-rd);
    float spe=pow(clamp(dot(n,hv),0.0,1.0),56.0);
    float ao=1.0;
    if(uE.w==0){ float occ=0.0, sca=1.0; for(int i=1;i<=3;i++){ float hh=0.04*float(i); occ+=(hh-map(pw+n*hh).x)*sca; sca*=0.7; } ao=clamp(1.0-2.2*occ,0.35,1.0); }
    float under=pow(clamp(-n.y*0.85+0.15,0.0,1.0),2.0);
    if(m==6){
      float a=atan(pw.z,pw.x)/6.28318+0.5;
      float arc=uRing.y>=0.999?1.0:sstep(0.03,0.0,fract(a-uRing.x)-uRing.y);
      col=uSt*(0.35+1.25*arc*uRing.z)+vec3(0.25)*arc*uRing.z*fre;
    } else if(m==5){
      col=uSt*(0.6+0.9*uRing.z)+vec3(0.6)*spe;
    } else if(m==11){
      col=albedo(11,p)*(0.55+0.6*wrap)+vec3(0.5)*spe+uSt*0.15;
    } else if(m==2){
      vec3 rr=reflect(rd,n);
      float f0=uTint.r>0.3?0.45:0.05;
      float fs=f0+(1.0-f0)*pow(1.0-clamp(dot(n,-rd),0.0,1.0),4.0);
      col=uTint*(uTint.r>0.3?(0.22+0.35*wrap):(1.1+1.6*wrap))+envRefl(rr)*(0.18+0.82*fs)*(uTint.r>0.3?1.4:1.0);
      vec2 qf=p.xy/uR.xy;
      col+=uSt*0.22*sstep(0.1,-0.6,qf.y)*(0.5+0.5*uGlow);
      float fpx=px*1.82/min(uR.x,uR.y)*1.2;
      vec2 led=ledFace(qf,fpx);
      col=mix(col,vec3(1.0),shineMask(qf,fpx)*0.82);
      vec3 ec=uMix.w>0.5?dataColour(qf):uEyeC;
      col+=uEyeC*led.y*0.5;
      col=mix(col,uEyeC*1.15,led.x*(qf.y>0.04-0.24?1.0:0.0));
      col=mix(col,ec*1.05,led.x*(qf.y>0.04-0.24?0.0:1.0));
    } else {
      vec3 al=albedo(m,p);
      if(m==7 && p.z>0.0 && n.z>0.15) al=alienFace(p,al);
      col=al*(0.26+0.78*wrap+0.18*fil)*ao;
      col+=vec3(1.0)*spe*(m==10?0.9:0.32);
      col+=vec3(0.55,0.62,0.75)*fre*0.16;
      col+=al*uSt*under*0.45*uGlow;
    }
    alpha=1.0;
  } else {
    alpha=sstep(1.2,0.0,minRatio);
    if(alpha>0.0){ col=uShell*0.6; }
  }
  // ring glow halo (emissive, additive)
  vec3 glowC=uSt*ringGlow*0.55;
  col=col*alpha+glowC*(1.0-alpha*0.6);
  alpha=max(alpha,clamp(ringGlow*0.55,0.0,1.0));
  // bubble helmet
  if(uD.z==1 && uA.x==1){
    vec3 bc2=vec3(0.0,0.15+uPose.w,uPose2.x); float r2=1.38;
    vec3 o2=ro-bc2; float b2=dot(o2,rd); float c2=dot(o2,o2)-r2*r2; float h2=b2*b2-c2;
    if(h2>0.0){
      float t2=-b2-sqrt(h2);
      if(tHit<0.0||t2<tHit){
        vec3 n2=normalize(ro+rd*t2-bc2);
        float f2=pow(1.0-clamp(dot(n2,-rd),0.0,1.0),2.5);
        vec2 hq=rot(-0.62)*(n2.xy-vec2(-0.5,0.5)); float sp2=sstep(0.02,-0.02,sdBox2(hq,vec2(0.05,0.2),vec4(0.05)));
        vec3 bcol=vec3(0.75,0.88,1.0)*f2*0.8+vec3(1.0)*sp2*0.9;
        float ba=clamp(f2*0.7+sp2*0.8+0.04,0.0,1.0);
        col=col+bcol*ba*(1.0-alpha*0.3);
        alpha=max(alpha,ba);
      }
    }
  }
  // composite fx: back under, front over (premultiplied)
  col=col+back.rgb*back.a*(1.0-alpha); alpha=alpha+back.a*(1.0-alpha);
  col=col*(1.0-front.a)+front.rgb*front.a; alpha=alpha+front.a*(1.0-alpha);
  // tone + gamma (col is premultiplied linear)
  vec3 oc2=alpha>0.0?col/alpha:vec3(0.0);
  oc2=oc2/(1.0+0.12*oc2);
  oc2=pow(clamp(oc2,0.0,1.0),vec3(1.0/2.2));
  fragColor=vec4(oc2*alpha,alpha);
}`;
