// The startup view has no script or external resources. Keep the artwork and its
// motion together so the same inline SVG also works as a still on the error page.
const signals = [-32, -16, 0, 16, 32]
  .map(
    (x, i) => `
    <g transform="translate(${x} 0)" style="--delay:${-2420 + i * 130}ms">
      <g class="signal">
        <use href="#silver" transform="scale(.084)"/>
        <g class="flash"><use href="#amber" transform="scale(.0868)"/></g>
      </g>
    </g>`
  )
  .join("");

const relay = `<svg class="relay" viewBox="0 0 240 180" aria-hidden="true">
  <defs>
    <radialGradient id="blackBody" cx=".34" cy=".285" r=".754">
      <stop stop-color="#565961"/>
      <stop offset=".23" stop-color="#2c3037"/>
      <stop offset=".46" stop-color="#0d1015"/>
      <stop offset=".7" stop-color="#06080c"/>
      <stop offset=".84" stop-color="#12151a"/>
      <stop offset=".91" stop-color="#2a2e35"/>
      <stop offset=".99" stop-color="#53555c"/>
      <stop offset="1" stop-color="#17191d"/>
    </radialGradient>
    <radialGradient id="amberBody" cx=".347" cy=".255" r=".775">
      <stop stop-color="#fff1a0"/>
      <stop offset=".17" stop-color="#ffa537"/>
      <stop offset=".43" stop-color="#ff7213"/>
      <stop offset=".68" stop-color="#fa4e05"/>
      <stop offset=".84" stop-color="#d73400"/>
      <stop offset=".915" stop-color="#ff5d03"/>
      <stop offset=".965" stop-color="#fe9c39"/>
      <stop offset="1" stop-color="#cf4216"/>
    </radialGradient>
    <linearGradient id="silverBody" x1=".35" y1="0" x2=".61" y2="1">
      <stop stop-color="#87929e"/>
      <stop offset=".09" stop-color="#fdfdff"/>
      <stop offset=".16" stop-color="#eee"/>
      <stop offset=".28" stop-color="#a0a8ad"/>
      <stop offset=".39" stop-color="#2a3036"/>
      <stop offset=".44" stop-color="#080909"/>
      <stop offset=".49" stop-color="#555d61"/>
      <stop offset=".54" stop-color="#f3fafc"/>
      <stop offset=".71" stop-color="#bac1c6"/>
      <stop offset=".87" stop-color="#747d85"/>
      <stop offset="1" stop-color="#eff5fa"/>
    </linearGradient>
    <radialGradient id="rim" r=".501">
      <stop offset=".77" stop-color="white" stop-opacity="0"/>
      <stop offset=".935" stop-color="white" stop-opacity=".1"/>
      <stop offset=".975" stop-color="#e7effa" stop-opacity=".5"/>
      <stop offset="1" stop-color="#3a444f" stop-opacity=".4"/>
    </radialGradient>
    <linearGradient id="sky" x1=".15" y1="0" x2=".67" y2="1">
      <stop stop-color="white" stop-opacity=".54"/>
      <stop offset=".66" stop-color="#eff5ff" stop-opacity=".065"/>
      <stop offset="1" stop-color="#e2edff" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="glint">
      <stop stop-color="white" stop-opacity=".91"/>
      <stop offset=".44" stop-color="white" stop-opacity=".35"/>
      <stop offset="1" stop-color="white" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glow">
      <stop stop-color="#ff7011" stop-opacity=".31"/>
      <stop offset=".46" stop-color="#ff6610" stop-opacity=".12"/>
      <stop offset="1" stop-color="#ff771b" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="shadow">
      <stop stop-color="#110d0b" stop-opacity=".18"/>
      <stop offset=".58" stop-color="#171513" stop-opacity=".055"/>
      <stop offset="1" stop-color="#191410" stop-opacity="0"/>
    </radialGradient>
    <g id="highlights" fill="white">
      <circle r="50" fill="url(#rim)"/>
      <path d="M-46 8C-46-24 -24-49 4-47Q28-46 37-26C10-34 -12-7 -46 8Z" fill="url(#sky)" opacity=".83"/>
      <ellipse rx="19" ry="8.5" cx="-23" cy="-29" transform="rotate(-38 -23 -29)" fill="url(#glint)" opacity=".72"/>
      <path d="M-36-22Q-29-35-12-40L-17-32Q-27-28-36-22" opacity=".38"/>
      <path d="M-27 36Q10 63 39 22Q16 54-27 36" opacity=".45"/>
      <path d="M38-18Q52 3 33 27Q45 6 38-18" opacity=".5"/>
    </g>
    <g id="amber">
      <circle r="50" fill="url(#amberBody)"/>
      <ellipse cx="5" cy="18" rx="33" ry="22" fill="#ffbd54" opacity=".23"/>
      <path d="M-44-9Q-9 6 44-20Q-6 14-44-9" fill="#fff" opacity=".16"/>
      <path d="M-39 19Q-8-6 46 8Q2 0-39 19" fill="#ffdaa3" opacity=".31"/>
      <use href="#highlights"/>
    </g>
    <g id="silver">
      <circle r="50" fill="url(#silverBody)"/>
      <use href="#highlights"/>
      <path d="M-32 8Q-38-18-16-40Q-31-12-23 6Z" fill="white" opacity=".8"/>
      <path d="M.3-39Q31-28 34-2Q23-23 .3-39" fill="white" opacity=".75"/>
    </g>
    <g id="ant" color="#f9f5ee" transform="scale(.301) translate(-64 -64)">
      <g fill="currentColor" transform="translate(2.545 2.545)">
        <circle cx="36.315" cy="36.315" r="9.45"/>
        <circle cx="54.829" cy="54.829" r="14.175"/>
        <circle cx="80.946" cy="80.946" r="20.189"/>
        <circle cx="76.737" cy="26.93" r="5.155"/>
        <circle cx="26.93" cy="76.737" r="5.155"/>
        <path transform="translate(48.45 28.776)" d="M-.389 3.049l20.337-4.723.777 3.348-20.336 4.722z"/>
        <path transform="translate(65.44 33.349)" d="M7.607 1.061l-6.256 7.967-2.702-2.123 6.255-7.966z"/>
        <path transform="translate(33.349 65.44)" d="M9.028 1.351l-7.967 6.256-2.122-2.703 7.966-6.255z"/>
        <path transform="translate(35.066 77.37)" d="M.133-1.713l22.754 1.773-.267 3.426-22.753-1.773z"/>
      </g>
    </g>
  </defs>
  <g transform="translate(120 90)">
    <path d="M-72 0H72" stroke="currentColor" opacity=".16" stroke-dasharray=".2 4" stroke-linecap="round" stroke-width="1.8"/>
    <g transform="translate(-72 0)">
      <circle class="pulse outgoing" r="21" stroke="currentColor" stroke-width=".95" fill="none"/>
      <g class="sender">
        <ellipse rx="26" ry="5" cy="33" fill="url(#shadow)"/>
        <g transform="scale(.43)">
          <circle r="50" fill="url(#blackBody)"/>
          <use href="#highlights"/>
          <use href="#ant"/>
        </g>
      </g>
    </g>
    <g transform="translate(72 0)">
      <circle class="pulse" r="19" stroke="#ff6818" stroke-width="1.12" fill="none"/>
      <g class="receiver">
        <ellipse rx="24" ry="5" cy="33" fill="url(#shadow)"/>
        <circle r="30" fill="url(#glow)"/>
        <use href="#amber" transform="scale(.346)"/>
      </g>
    </g>${signals}
  </g>
</svg>`;

const relayStyle = `
.relay { display:block; width:clamp(176px,28.5vh,264px); transform:scale(.91); color:var(--ink) }
.failed .relay { width:135px; opacity:.68 }
.pulse, .flash { opacity:0 }
@media (prefers-reduced-motion:no-preference) {
  .connecting { --cycle:2.64s }
  .connecting .pulse { animation:echo var(--cycle) cubic-bezier(.18,.64,.27,1) -.45s infinite }
  .connecting .outgoing { animation-delay:-1.77s }
  .connecting .sender, .connecting .receiver { animation:send var(--cycle) cubic-bezier(.49,.01,.27,.99) infinite }
  .connecting .receiver { animation-name:receive }
  .connecting .signal, .connecting .flash { animation:handoff var(--cycle) ease-in-out var(--delay) infinite }
  .connecting .flash { animation-name:transmit }
}
@keyframes echo {
  0% { transform:scale(.92); opacity:.69 }
  35%,100% { transform:scale(1.85); opacity:0 }
}
@keyframes send {
  0%,43%,64%,100% { transform:translateX(0) }
  8% { transform:translateX(10px) }
  20% { transform:translateX(-1px) }
  75% { transform:translateX(-6px) }
  86% { transform:translateX(1px) }
}
@keyframes receive {
  0%,24%,55%,74%,100% { transform:translateX(0) }
  34% { transform:translateX(7px) }
  42% { transform:translateX(-1px) }
  59% { transform:translateX(-10px) }
}
@keyframes handoff {
  0%,38%,70%,100% { transform:scale(.64) }
  11% { transform:scale(1.62) translateY(-5px) }
  24% { transform:scale(.72) }
  55% { transform:scale(1.25) translateY(4px) }
}
@keyframes transmit {
  0%,34%,100% { opacity:0 }
  12%,22% { opacity:1 }
}`;

module.exports = { relay, relayStyle };
