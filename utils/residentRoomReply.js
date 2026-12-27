'use strict';
const { parseMentions } = require('./residentRoomMentions');
function replyState(thread, message) {
  if (!message.awaitUserReply || message.replyState === 'ended') return 'ended';
  if (message.replySeq) {
    const delivery = thread.deliveries.find(d => d.seq === message.replySeq && d.to === message.author.id && d.kind === 'message');
    if (delivery && delivery.state !== 'dropped') return 'answered';
  }
  return message.replyState === 'dismissed' ? 'dismissed' : 'waiting';
}
function waiting(thread, agents, isStopped) {
  return thread.messages.filter(m => replyState(thread, m) === 'waiting' && agents.some(a => a.id === m.author.id) && !isStopped(m.author.id));
}
function recipients(thread, text, agents, isStopped) {
  const waits = waiting(thread, agents, isStopped);
  let mentions = parseMentions(text, agents);
  if (!mentions.length) mentions = [...new Set(waits.map(m => m.author.id))].map(id => ({ ...agents.find(a => a.id === id), status: 'found' }));
  mentions = mentions.map(m => ({ ...m, status: m.status !== 'found' ? m.status : thread.stopped ? 'thread-stopped' : isStopped(m.id) ? 'stopped' : thread.limitReached && !waits.some(w => w.author.id === m.id) ? 'limit-reached' : 'queued' }));
  const queued = mentions.filter(m => m.status === 'queued');
  const count = thread.messages.filter(m => ['waiting', 'dismissed'].includes(replyState(thread, m)) && queued.some(q => q.id === m.author.id)).length;
  return { mentions, recipients: queued.map(({ id, name }) => ({ id, name })), count };
}
// recipients の結果を左右する状態（定義・停止・要返事と辞退の数・一時停止・往復の上限）。発言や配達の状況は含めない。
function recipientState(thread, agents, isStopped) {
  return JSON.stringify([thread.stopped === true, thread.limitReached === true, agents.map(({ id, name }) => {
    const states = thread.messages.filter(m => m.author.id === id).map(m => replyState(thread, m));
    return [id, name, !!isStopped(id), states.filter(s => s === 'waiting').length, states.filter(s => s === 'dismissed').length];
  })]);
}
module.exports = { replyState, waiting, recipients, recipientState };
