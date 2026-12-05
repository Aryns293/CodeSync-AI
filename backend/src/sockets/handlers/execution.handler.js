import { runCode } from '../../services/execution.service.js';
import { generateReview } from '../../services/gemini.service.js';
import {
  rooms,
  roomData,
  ydocs,
  roomCompileTime,
  roomReviewTime,
  throttled,
  tryAcquireRoomLock,
  releaseRoomLock,
  parseSocketPayload,
} from '../state.js';
import { compilePayloadSchema, roomPayloadSchema } from '../schemas.js';

const ROOM_LOCK_COOLDOWN_MS = 5000;

function mapAIReviewError(error) {
  // Map the underlying error to something useful for the user — the raw
  // SDK message often leaks upstream provider details that aren't actionable.
  const msg = error.message ?? '';
  if (
    msg.includes('not configured') ||
    msg.includes('API key not valid') ||
    msg.includes('API_KEY_INVALID')
  ) {
    return 'AI review is not configured on this server. Contact the administrator.';
  }
  if (msg.includes('quota') || msg.includes('RESOURCE_EXHAUSTED')) {
    return 'AI review quota exceeded. Please try again later.';
  }
  if (msg.includes('model') || msg.includes('NOT_FOUND')) {
    return 'AI review model is unavailable. Contact the administrator.';
  }
  return 'AI review failed — please try again in a moment.';
}

/**
 * Guards a room-scoped operation with per-socket throttling, room readiness
 * checks, and an exclusive per-room lock + cooldown released in finally.
 */
async function runWithRoomLock({
  socket,
  roomId,
  throttleKey,
  throttleMs,
  lockMap,
  emitRejection,
  messages,
  task,
}) {
  if (!rooms.has(roomId)) return;

  if (throttled(socket, throttleKey, throttleMs)) {
    emitRejection(messages.throttled);
    return;
  }

  const roomInfo = roomData.get(roomId);
  const doc = ydocs.get(roomId);
  if (!roomInfo || !doc) {
    emitRejection(messages.notReady, { isError: true });
    return;
  }

  // Per-room lock + cooldown so multiple users don't step on each other.
  const lockRejection = tryAcquireRoomLock(lockMap, roomId, ROOM_LOCK_COOLDOWN_MS);
  if (lockRejection) {
    emitRejection(messages[lockRejection]);
    return;
  }

  const code = doc.getText('code').toString();
  const language = roomInfo.language || 'cpp';

  try {
    await task({ code, language });
  } finally {
    releaseRoomLock(lockMap, roomId);
  }
}

export function registerExecutionHandlers(io, socket, ctx) {
  socket.on('compileCode', async (payload) => {
    const parsed = parseSocketPayload(socket, compilePayloadSchema, payload);
    if (!parsed) return;
    const { roomId, stdin } = parsed;
    if (roomId !== ctx.currentRoom) return;

    await runWithRoomLock({
      socket,
      roomId,
      throttleKey: 'compile',
      throttleMs: 3000,
      lockMap: roomCompileTime,
      emitRejection: (output, { isError = false } = {}) =>
        socket.emit('codeResponse', {
          run: isError ? { output, isError: true } : { output },
        }),
      messages: {
        throttled: 'Slow down a little - please wait a couple seconds between runs.',
        notReady: 'Room is not ready yet — please try again in a moment.',
        busy: 'Room is busy — code is currently executing.',
        cooldown: 'Room is busy — someone just ran code. Wait a moment.',
      },
      task: async ({ code, language }) => {
        try {
          const result = await runCode({
            language,
            code,
            stdin,
            roomId,
            userId: socket.user.id,
          });
          io.to(roomId).emit('codeResponse', { run: result });
        } catch (error) {
          console.error('compileCode unexpected error:', error);
          io.to(roomId).emit('codeResponse', {
            run: { output: `Error: ${error.message}`, isError: true },
          });
        }
      },
    });
  });

  socket.on('getAIReview', async (payload) => {
    const parsed = parseSocketPayload(socket, roomPayloadSchema, payload);
    if (!parsed) return;
    const { roomId } = parsed;
    if (roomId !== ctx.currentRoom) return;

    await runWithRoomLock({
      socket,
      roomId,
      throttleKey: 'review',
      throttleMs: 8000,
      lockMap: roomReviewTime,
      emitRejection: (message) => socket.emit('AIReview', message),
      messages: {
        throttled: 'Please wait a few seconds before requesting another review.',
        notReady: 'Room is not ready yet — please try again in a moment.',
        busy: 'Room is busy — AI review is currently in progress.',
        cooldown: 'Room is busy — someone just requested an AI review. Wait a moment.',
      },
      task: async ({ code, language }) => {
        try {
          const text = await generateReview(code, language);
          io.to(roomId).emit('AIReview', text);
        } catch (error) {
          console.error('AI Review error [full]:', error.message, error.stack ?? '');
          io.to(roomId).emit('AIReview', mapAIReviewError(error));
        }
      },
    });
  });
}
