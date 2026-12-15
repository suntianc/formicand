// Ant genera. Formica, the genus Formicand is named after, stays the product's own.
// Short, well-known genera come first.
const genera = [
  "Atta",
  "Lasius",
  "Messor",
  "Myrmica",
  "Camponotus",
  "Oecophylla",
  "Eciton",
  "Cataglyphis",
  "Pheidole",
  "Myrmecia",
  "Polyrhachis",
  "Tapinoma",
  "Solenopsis",
  "Tetramorium",
  "Temnothorax",
  "Aphaenogaster",
  "Crematogaster",
  "Pogonomyrmex",
  "Acromyrmex",
  "Dorylus",
  "Odontomachus",
  "Harpegnathos",
  "Gigantiops",
  "Daceton",
  "Cephalotes",
  "Dinoponera",
  "Paraponera",
  "Polyergus",
  "Myrmecocystus",
  "Iridomyrmex",
  "Linepithema",
  "Leptogenys",
  "Ectatomma",
  "Rhytidoponera",
  "Diacamma",
  "Neoponera",
  "Azteca",
  "Dolichoderus",
  "Liometopum",
  "Anoplolepis",
  "Nylanderia",
  "Prenolepis",
  "Plagiolepis",
  "Brachymyrmex",
  "Melophorus",
  "Opisthopsis",
  "Calomyrmex",
  "Echinopla",
  "Myrmoteras",
  "Pseudomyrmex",
  "Tetraponera",
  "Myrmecina",
  "Pristomyrmex",
  "Wasmannia",
  "Monomorium",
  "Cardiocondyla",
  "Carebara",
  "Cyphomyrmex",
  "Trachymyrmex",
  "Apterostigma",
  "Meranoplus",
  "Strumigenys",
  "Anochetus",
  "Amblyopone",
  "Proceratium",
  "Platythyrea",
  "Technomyrmex",
  "Ochetellus",
  "Forelius",
  "Dorymyrmex",
  "Neivamyrmex",
  "Aenictus"
];

function hashId(id) {
  let value = 0;
  for (const char of id) value = (Math.imul(value, 31) + char.codePointAt(0)) >>> 0;
  return value;
}

/** Where a durable ID sits in the genus list, before letter designations. */
function nameIndex(agentId) {
  const number = /^subagent[_-](\d+)$/.exec(agentId)?.[1];
  return number && Number.isSafeInteger(Number(number)) ? Math.max(0, Number(number) - 1) : hashId(agentId);
}

/** The API uses stable role IDs. Custom agent names pass through unchanged. */
export const ROLE_NAMES = { main: "Maestro", executor: "Executor", reviewer: "Reviewer" };

/** A durable ID always has the same name, including in older task snapshots.
 * @param {string} agentId
 * @returns {string}
 */
export function agentDisplayName(agentId) {
  if (agentId === "main") return ROLE_NAMES.main;
  const index = nameIndex(agentId);
  // Letter designations keep names unique once every genus is used.
  let generation = Math.floor(index / genera.length);
  let designation = "";
  while (generation > 0) {
    designation = String.fromCharCode(65 + ((generation - 1) % 26)) + designation;
    generation = Math.floor((generation - 1) / 26);
  }
  return genera[index % genera.length] + (designation ? ` ${designation}` : "");
}

// A stable assignment avoids changing identities on every catalog update.
export const PORTRAITS = [
  "01-ivory",
  "02-cobalt",
  "03-ember",
  "04-titan",
  "05-mint",
  "06-plum",
  "07-brass",
  "08-ruby",
  "09-frost"
];

// A task's random ID seeds a stable order across views, devices and restarts.
// A stride coprime to nine visits every portrait before repeating.
const STRIDES = [1, 2, 4, 5, 7, 8];

export function agentAvatar(agentId, taskId = "") {
  if (!agentId) return "";
  if (agentId === "main")
    return '<img class="agent-avatar is-main" src="/assets/brand/overview.webp" alt="" decoding="async" draggable="false">';
  const seed = hashId(taskId ?? "");
  const stride = STRIDES[(seed >>> 8) % STRIDES.length];
  const portrait = PORTRAITS[(seed + (nameIndex(agentId) % genera.length) * stride) % PORTRAITS.length];
  return `<span class="agent-avatar is-delegate" aria-hidden="true" style="--avatar-dark: url(/assets/brand/agents/${portrait}.webp); --avatar-light: var(--avatar-dark)"></span>`;
}

/** The display name of one agent, including names persisted by older snapshots.
 * @param {Record<string, any>} [agent]
 * @returns {string}
 */
export function agentName(agent = {}) {
  if (agent.__main || agent.agentId === "main") return ROLE_NAMES.main;
  if (/^subagent[_-]\d+$/.test(agent.agentId || "")) return agentDisplayName(agent.agentId);
  return agent.name || (agent.agentId ? agentDisplayName(agent.agentId) : "");
}
