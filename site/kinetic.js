// The renderer lives in its own scope so the static homepage can also open via file://.
function makeWorld(canvas) {
  const T = FormicandThree;
  const PI = Math.PI,
    TAU = 2 * PI,
    { sin, cos, min, max } = Math;
  const v = (...a) => new T.Vector3(...a);
  const clamp = (x) => max(0, min(x, 1)),
    smooth = (x) => ((x = clamp(x)), x * x * (3 - 2 * x));
  // A rounded, beveled metal fin shared by all instances.
  function fin() {
    const p = [],
      n = [],
      ind = [],
      s = 6;
    const w = 0.965,
      h = 0.49,
      r = 0.228,
      b = 0.016,
      t = 0.023;
    const levels = [
      [t, b, PI / 2],
      [t - 0.003, 0.004, PI * 0.25],
      [t - b, 0, 0],
      [-t + b, 0, 0],
      [-t + 0.003, 0.004, -PI * 0.25],
      [-t, b, -PI / 2]
    ];
    let m = 4 * (s + 1);
    for (let j = 0; j < levels.length; j++) {
      let [z, bv, alpha] = levels[j];
      for (let i = 0; i < m; i++) {
        let q = Math.floor(i / (s + 1)),
          th = (q + (i % (s + 1)) / s) * PI * 0.5;
        let x = (q === 0 || q === 3 ? w - r : r - w) + (r - bv) * cos(th),
          y = (q < 2 ? h - r : r - h) + (r - bv) * sin(th);
        p.push(x, y, z);
        n.push(cos(alpha) * cos(th), cos(alpha) * sin(th), sin(alpha));
        const a = j * m + i,
          k = j * m + ((i + 1) % m);
        if (j) ind.push(a, k, k - m, k - m, a - m, a);
        if (i > 0 && i < m - 1 && j === 0) ind.push(0, a, k);
        if (i > 0 && i < m - 1 && j === levels.length - 1) ind.push(j * m, k, a);
      }
    }
    let geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.Float32BufferAttribute(p, 3));
    geo.setAttribute("normal", new T.Float32BufferAttribute(n, 3));
    geo.setIndex(ind);
    return geo;
  }
  const vertex = `
varying vec3 vp,vn,lp,ln;
varying float id;
void main(){
  vec3 pos=position;
  lp=pos; ln=normal;
  #ifdef USE_INSTANCING
    id=float(gl_InstanceID);
    mat4 mv=modelViewMatrix*instanceMatrix;
  #else
    id=0.;
    mat4 mv=modelViewMatrix;
  #endif
  vec4 pt=mv*vec4(pos,1.);
  vp=pt.xyz;vn=mat3(mv)*normal;
  gl_Position=projectionMatrix*pt;
}`;
  const fragment = `
uniform float time,kind,state,quantity,energy,flash;
varying vec3 vp,vn,lp,ln;
varying float id;
float sat(float x){return clamp(x,0.,1.);}
float link(vec2 p,vec2 a,vec2 b){
 vec2 q=p-a,d=b-a;
 return length(q-d*clamp(dot(q,d)/dot(d,d),0.,1.));}
float mark5(vec2 p){
 vec2 a=vec2(-25.,25.), b=vec2(-6.,6.), c=vec2(19.,-19.), d=vec2(15.,35.),e=vec2(-35.,-15.);
 float dd=min(min(length(p-a)-9.45,length(p-b)-14.175),min(length(p-c)-20.2,min(length(p-d)-5.16,length(p-e)-5.16)));
 dd=min(dd,min(link(p,vec2(-13.,28.),vec2(7.,33.)),link(p,vec2(10.,29.),vec2(4.,21.)))-1.75);
 dd=min(dd,min(link(p,vec2(-29.,-10.),vec2(-21.,-4.)),link(p,vec2(-28.,-16.),vec2(-6.,-18.)))-1.75);
 float aa=max(fwidth(dd)*.5,.5);return 1.-smoothstep(-aa,aa,dd);}
float hash(vec2 p){return fract(52.982 * fract(dot(p,vec2(.06711056,.00583715))));}
float strip(float x,float a,float b,float w){return smoothstep(a-w,a+w,x)*(1.-smoothstep(b-w,b+w,x));}
vec3 room(vec3 r,float bl){
 vec3 bottom=vec3(.955,.937,.91);
 vec3 sky=vec3(.86,.897,.95);
 float v=r.y-.16*r.x+.1*r.z;
 float w=bl+.012;
 float top=smoothstep(-.12-w,.57+w,v);
 float floor=1.-smoothstep(-.56-w,-.24+w,v);
 vec3 c=mix(vec3(.028,.035,.045),sky,top)+bottom*floor;
 c+=vec3(.6,.58,.56)*strip(v,-.64,-.54,w*1.4);
 c+=vec3(.92,.965,1.)*strip(v,.18,.29,.01+w)*(1.-smoothstep(.15,.65,r.x));
 c*=1.-.89*strip(r.x-.36*r.y,-.65,-.49,.03+w)*smoothstep(-.4,.35,r.z);
 c*=1.-.95*strip(r.z+.34*r.x,-.65,-.22,.03+w)*smoothstep(-.5,.2,v);
 c*=1.-.74*strip(v,.52,.8,w*2.)*smoothstep(.0,.2,r.x);
 c+=vec3(1.9,1.94,2.)*strip(r.y-r.x*.47,.73,.93,w)*smoothstep(-.12,.45,r.z);
 c+=vec3(1.,.98,.89)*strip(r.x+.26*r.y,.71,.81,w)*smoothstep(-.55,.3,r.y);
 c+=vec3(1.)*strip(r.x-r.y*.27,-.98,-.84,w)*smoothstep(-.55,.1,v);
 c+=vec3(.88,.91,1.)*strip(v,.027,.045,w*.5);
 return c;
}
void main(){
 vec3 N=normalize(vn);
 vec3 V=normalize(-vp);
 vec3 R=reflect(-V,N);
 float fres=pow(1.-sat(dot(N,V)),3.5);
 vec3 L=normalize(vec3(-.52,.81,.38));
 float dl=sat(dot(N,L));
 float grain=hash(gl_FragCoord.xy);
 vec3 C;
 if(kind<.5){
   float bevel=abs(ln.z);
   float edge=smoothstep(.955,1.,max(abs(lp.x)/.965,abs(lp.y)/.49));
   float occ=smoothstep(.18,1.02,max(abs(lp.x)/.965,abs(lp.y)/.49));
   float f=id/quantity;
   float zone=cos((f-.11)*6.28318);
   vec3 base=room(R,.094)*vec3(.913,.946,.997);
   float light=sat(.45+N.y*.37+.19*N.z);
   float wave=.5+.5*cos(18.85*f-.41*time);
   float vis=.55+.45*(.5+.5*cos(6.283*f+.39*time));
   C=base*.46+vec3(.38,.387,.4)*light+.056+dl*.096;
   C*=mix(.96,.11+.86*pow(occ,2.),bevel*bevel);
   C*=.67+.33*sat(.48+.53*lp.x);
   C=mix(C,C*vec3(.08,.088,.099)+.014,smoothstep(.0,1.,state)*.60);
   C+=.035;
   C*=.75+.25*vis;
   C+=fres*.15*occ;
   C+=pow(dl,16.)*.19;
   C+=.022*(grain-.5);
   float mark=smoothstep(.988,.993,zone);
   float strip=1.-smoothstep(.023,.12,abs(f-.56));
   float e=pow(max(0.,cos(f*6.283-time*.55)),86.);
   C+=vec3(.32,.065,.007)*e;
   if(mark>.1)C=C*vec3(.95,.44,.115)+vec3(.43,.055,.003)*(.3+occ+.22*dl);
   C+=vec3(1.,.27,.013)*max(0.,flash)*occ;
 }else if(kind<1.5){
   vec3 env=room(R,.067);
   float glow=pow(sat(dot(N,normalize(vec3(-.45,.7,.55)))),5.);
   float under=pow(sat(dot(N,normalize(vec3(.33,-.51,.72)))),7.);
   C=vec3(.035,.042,.055)+env*(.058+.35*fres)+vec3(.18,.192,.214)*glow+.024*under;
   C+=pow(sat(dot(R,normalize(vec3(-.28,.85,.52)))),35.)*.25;
   C+=vec3(.65,.115,.018)*pow(sat(dot(R,normalize(vec3(.7,-.61,.38)))),18.)*(.2+.19*energy);
   C+=pow(fres,2.)*.23;
   C+=.015*(grain-.5);
   float l=dot(N,L);
   vec3 amber=mix(vec3(.65,.072,.012),vec3(1.,.48,.07),sat(l+.5)) +env*(.06+.55*fres);
   C=mix(C,amber,energy*step(kind,1.1));
   float logo=mark5(lp.xy*147.)*step(0.,lp.z)*step(kind,1.1);
   C=mix(C,vec3(.95,.935,.915)-lp.y*.2,logo*.98);

 }else if(kind<2.5){
   C=room(R,.045)*vec3(.92,.96,.995)*.81+.018+dl*.09+fres*.15;
 }else{
   float l=dot(N,L);
   float rg=length(N.xy);
   vec3 env=room(R,.009);
   float f=.05+fres*.58;
   C=mix(vec3(.7,.075,.012),vec3(1.,.344,.04),sat(.55+.55*l));
   C+=vec3(.49,.29,.018)*pow(sat(dot(N,normalize(vec3(.44,-.5,.7)))),5.);
   C*=1.-.35*strip(rg,.77,.98,.08);
   C+=vec3(.29,.22,.1)*exp(-35.*abs(rg-.85))*sat(-N.y);
   C+=env*f+.7*pow(dl,44.);
   C+=vec3(.35,.144,0.)*energy;
 }
 C=mix(C,vec3(1.),smoothstep(1.,1.4,max(max(C.r,C.g),C.b))*.17);
 gl_FragColor=vec4(C,1.);
}`;

  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: "low-power"
  });
  const scene = new T.Scene(),
    cam = new T.PerspectiveCamera(31, 1, 0.1, 100);
  cam.position.z = 13.2;
  const world = new T.Group();
  scene.add(world);
  const ring = new T.Group();
  world.add(ring);
  const num = 156;
  const time = { value: 0 },
    state = { value: 0 },
    energy = { value: 0 },
    flash = { value: 0 };
  const mat = (kind) =>
    new T.ShaderMaterial({
      vertexShader: vertex,
      fragmentShader: fragment,
      uniforms: { time, kind: { value: kind }, state, energy, flash, quantity: { value: num } }
    });
  const metal = mat(0),
    onyx = mat(1),
    silver = mat(2),
    fire = mat(3);
  const fan = new T.InstancedMesh(fin(), metal, num);
  fan.frustumCulled = false;
  ring.add(fan);
  const sphereGeo = new T.SphereGeometry(1, 88, 56);
  const ball = (r, material, pos) => {
    let b = new T.Mesh(sphereGeo, material);
    b.scale.setScalar(r);
    b.position.copy(v(...pos));
    world.add(b);
    return b;
  };
  const core = ball(1.02, onyx, [0, 0, 0]);
  const moons = [
    ball(0.424, fire, [1.9, -1.36, 1.6]),
    ball(0.32, silver, [-2.18, 1.49, 1.55]),
    ball(0.185, mat(1.25), [2.25, 1.7, 0.29]),
    ball(0.105, silver, [-2.46, -1.56, 0.3])
  ];
  const orbits = [];
  for (let k = 0; k < 2; k++) {
    let pts = [];
    for (let i = 0; i < 256; i++) {
      let a = (TAU * i) / 256;
      pts.push(v(3.43 * cos(a), 3.43 * sin(a), 0));
    }
    let geo = new T.BufferGeometry().setFromPoints(pts);
    let wire = new T.LineLoop(
      geo,
      new T.LineBasicMaterial({
        transparent: true,
        color: 0x635949,
        opacity: k === 0 ? 0.32 : 0.19,
        depthWrite: false
      })
    );
    world.add(wire);
    orbits.push(wire);
  }
  const tracer = new T.Group();
  world.add(tracer);
  for (let i = 0; i < 2; i++) {
    let dots = [];
    for (let j = 0; j < 160; j++) {
      let a = (TAU * j) / 160;
      dots.push(v(3.31 * cos(a), 3.31 * sin(a), 0));
    }
    let nodes = new T.Points(
      new T.BufferGeometry().setFromPoints(dots),
      new T.PointsMaterial({
        size: 0.014,
        color: 0x686667,
        transparent: true,
        opacity: 0.48,
        depthWrite: false
      })
    );
    tracer.add(nodes);
  }
  const dummy = new T.Object3D(),
    axis = v(),
    rad = v(),
    bin = v(),
    tangent = v(),
    mx = new T.Matrix4();
  const point = (a, t, target) => {
    const r = 2.05 + 0.17 * cos(2 * a + t * 0.19 + 0.4);
    return target.set(r * cos(a), r * sin(a), 0.39 * sin(2 * a + 0.35 * t + 0.9));
  };
  // Scroll progress blends the closed ring, three working groups, and the Queen core.
  const tick = (t, s = 0, ax = 0, ay = 0, zoom = 1, bank = 0, hit = 0) => {
    time.value = t;
    state.value = s;
    flash.value = hit;
    const a1 = smooth(s),
      a2 = smooth(s - 1),
      a3 = smooth(s - 2);
    const b = a1 - a2,
      c = a2 - a3;
    energy.value = c;
    world.rotation.set(
      ay + 0.07 * sin(t * 0.3),
      ax + 0.072 * cos(t * 0.36),
      0.04 * sin(t * 0.22) + bank,
      "YXZ"
    );
    world.scale.setScalar(zoom);
    core.scale.setScalar(1.01 - b * 0.27 + c * 0.03);
    core.rotation.set(-ay * 0.72, -ax * 0.72, -bank * 0.77);
    ring.rotation.set(
      -0.58 + 0.09 * sin(t * 0.24) + 0.4 * b + 0.36 * c,
      0.18 + 0.14 * cos(t * 0.23) - 0.21 * b - 0.06 * c,
      0.89 + 0.095 * sin(t * 0.25) + 1.58 * b + 4.42 * c,
      "ZXY"
    );
    for (let i = 0; i < num; i++) {
      const f = i / num,
        a = f * TAU + t * 0.091;
      point(a, t, dummy.position);
      let A = a * 1.5 - 0.31 * t + 1.77;
      tangent
        .copy(point(a + 0.002, t, axis))
        .sub(dummy.position)
        .normalize();
      rad.set(cos(a), sin(a), 0).normalize();
      bin.crossVectors(tangent, rad).normalize();
      rad.crossVectors(bin, tangent).normalize();
      if (b > 0) {
        const g = Math.floor(3 * f),
          k = (i % 52) / 52;
        const beta = (TAU / 3) * (g + 0.5) + 0.091 * t;
        const phi = beta + 0.92 * (k - 0.5) * 1.93;
        axis.set(2.34 * cos(phi), 2.34 * sin(phi), 0.58 * sin(3 * phi - 0.33 * t));
        dummy.position.lerp(axis, b);
        let pa = a + (phi - a) * b;
        rad.set(cos(pa), sin(pa), 0);
        bin.lerp(axis.set(0, 0, -1), b).normalize();
        tangent.crossVectors(rad, bin).normalize();
      }
      if (c > 0) {
        let ph = a;
        axis.set(2.15 * cos(ph), 2.15 * sin(ph), 0.59 * sin(3 * ph + t * 0.34));
        dummy.position.lerp(axis, c);
        rad.set(cos(ph), sin(ph), 0);
        bin.lerp(axis.set(0, 0, -1), c).normalize();
        tangent.crossVectors(rad, bin).normalize();
      }
      bin.crossVectors(tangent, rad).normalize();
      mx.makeBasis(rad, bin, tangent);
      dummy.quaternion.setFromRotationMatrix(mx);
      dummy.rotateZ(A * (1 - c) + c * (0.33 * sin(a * 5 + t * 0.6)));
      dummy.rotateY((0.18 + 0.16 * sin(2 * a + t * 0.24)) * cos(A));
      dummy.scale.set(
        1 - 0.33 * b + c * (-0.41 + 0.25 * cos(5 * a + t * 0.6)),
        0.92 + 0.13 * sin(t * 0.49 + 2 * a) - 0.51 * c,
        1 + 0.19 * b - 0.22 * c
      );
      dummy.updateMatrix();
      fan.setMatrixAt(i, dummy.matrix);
    }
    let q = 0.25 * t;
    moons[0].position.set(2.11 + 0.31 * sin(q), -1.28 + 0.37 * cos(q + 0.8), 2.37 + 0.14 * sin(q));
    moons[1].position.set(-2.23 + 0.31 * sin(q + 0.4), 1.31 + 0.34 * cos(q), 2.1 + 0.12 * sin(q));
    moons[2].position.set(2.15 + 0.4 * sin(q), 1.7 + 0.29 * cos(q), 1.1);
    moons[3].position.set(-2.3 + 0.23 * sin(q), -1.82 + 0.13 * cos(q), 1.9);
    moons.forEach((m, i) => {
      const a = (TAU * i) / 3 + t * 0.21 + 0.63;
      m.position.lerp(axis.set(1.48 * cos(a), 1.48 * sin(a), i === 3 ? -2.2 : 1.1), b);
      m.position.lerp(axis.set(2.89 * cos(i * 1.57 + 0.6 + q), 2.89 * sin(i * 1.57 + 0.6 + q), 0.9), c);
    });
    orbits[0].rotation.set(0.86 + 0.11 * sin(q), 0.38 + q * 0.25, 0.73 - 0.11 * cos(q), "ZXY");
    orbits[1].rotation.set(1.18 + 0.17 * cos(q), -0.37, 0.05 + 0.12 * sin(q), "ZXY");
    orbits[1].scale.setScalar(0.95);
    tracer.rotation.z = 0.18 * t;
    tracer.children[0].rotation.set(0.6, 0.38, 0.22);
    tracer.children[1].rotation.set(-0.73, 1.1, 0.3);

    fan.instanceMatrix.needsUpdate = true;
    renderer.render(scene, cam);
  };
  const resize = (w, h, dpr = 1) => {
    cam.aspect = w / h;
    cam.fov = (2 * Math.atan(3.82 / 13.2 / min(1, cam.aspect)) * 180) / PI;
    cam.updateProjectionMatrix();
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
  };
  return { tick, resize };
}
