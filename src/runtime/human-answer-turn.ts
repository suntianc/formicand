/**
 * Recovery marker for legacy questions that waited in the calling tool.
 * Keep in sync with `web/assets/human-question-view.js`. New decisions use
 * the original human.answer Inbox envelope and its requestId.
 */
export function humanAnswerTurn(question: string, answer: string): string {
  return `关于“${question}”，我的回答是：\n${answer}`;
}
