/**
 * Socket Execution & Room Lock Tests — CodeSync-AI
 *
 * Covers:
 *  - Per-room Infinity lock & 5-second cooldown for getAIReview
 *  - Rejection emissions go only to the requesting socket (no room-wide popups)
 *  - Lock release on generateReview failure & missing room state
 *  - Independence between compileCode and getAIReview room locks
 *  - Cleanup of roomReviewTime when a room becomes empty
 */

import { jest } from '@jest/globals';
import * as Y from 'yjs';

const mockRunCode = jest.fn();
const mockGenerateReview = jest.fn();
const mockFindOneAndUpdate = jest.fn();

await jest.unstable_mockModule('../backend/src/services/execution.service.js', () => ({
  runCode: mockRunCode,
}));

await jest.unstable_mockModule('../backend/src/services/gemini.service.js', () => ({
  generateReview: mockGenerateReview,
}));

await jest.unstable_mockModule('../backend/src/models/Room.model.js', () => ({
  Room: { findOneAndUpdate: mockFindOneAndUpdate },
}));

const { registerExecutionHandlers } = await import(
  '../backend/src/sockets/handlers/execution.handler.js'
);
const { removeUserFromRoom } = await import('../backend/src/sockets/persistence.js');
const {
  rooms,
  roomData,
  ydocs,
  lastAction,
  saveTimeouts,
  roomCompileTime,
  roomReviewTime,
} = await import('../backend/src/sockets/state.js');

const ROOM_ID = '11111111-1111-4111-8111-111111111111';

function createMockIo() {
  const roomEmit = jest.fn();
  const io = {
    to: jest.fn(() => ({ emit: roomEmit })),
    roomEmit,
  };
  return io;
}

function createMockSocket(id, userId) {
  const handlers = {};
  return {
    id,
    user: { id: userId, name: `User-${userId}` },
    emit: jest.fn(),
    on: jest.fn((event, fn) => {
      handlers[event] = fn;
    }),
    trigger: (event, payload) => handlers[event](payload),
  };
}

function setupRoomWithCode(roomId = ROOM_ID, code = 'console.log(1);', language = 'javascript') {
  const ydoc = new Y.Doc();
  ydoc.getText('code').insert(0, code);
  ydocs.set(roomId, ydoc);
  roomData.set(roomId, { language });
  rooms.set(roomId, new Map());
}

describe('Execution Handlers & Room Locks', () => {
  let nowSpy;
  let currentNow;

  beforeEach(() => {
    currentNow = 1_700_000_000_000;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
    mockRunCode.mockReset();
    mockGenerateReview.mockReset();
    mockFindOneAndUpdate.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    nowSpy.mockRestore();
    rooms.clear();
    roomData.clear();
    ydocs.clear();
    lastAction.clear();
    roomCompileTime.clear();
    roomReviewTime.clear();
    for (const handle of saveTimeouts.values()) clearTimeout(handle);
    saveTimeouts.clear();
  });

  it('locks the room while AI review is running and enforces a 5s cooldown after completion', async () => {
    setupRoomWithCode();
    const io = createMockIo();
    const socketA = createMockSocket('sock-a', 'user-a');
    const socketB = createMockSocket('sock-b', 'user-b');
    rooms.get(ROOM_ID).set(socketA.id, socketA.user);
    rooms.get(ROOM_ID).set(socketB.id, socketB.user);

    registerExecutionHandlers(io, socketA, { currentRoom: ROOM_ID });
    registerExecutionHandlers(io, socketB, { currentRoom: ROOM_ID });

    let resolveReview;
    mockGenerateReview.mockReturnValue(
      new Promise((resolve) => {
        resolveReview = resolve;
      })
    );

    const reviewPromise = socketA.trigger('getAIReview', { roomId: ROOM_ID });
    expect(roomReviewTime.get(ROOM_ID)).toBe(Infinity);
    expect(mockGenerateReview).toHaveBeenCalledTimes(1);

    // Concurrent request by User B while in flight
    await socketB.trigger('getAIReview', { roomId: ROOM_ID });
    expect(mockGenerateReview).toHaveBeenCalledTimes(1);
    expect(socketB.emit).toHaveBeenCalledWith(
      'AIReview',
      'Room is busy — AI review is currently in progress.'
    );
    expect(io.roomEmit).not.toHaveBeenCalled();

    // Finish the first review at t + 2s
    currentNow += 2000;
    resolveReview('### Review\nLooks good!');
    await reviewPromise;

    expect(io.to).toHaveBeenCalledWith(ROOM_ID);
    expect(io.roomEmit).toHaveBeenCalledWith('AIReview', '### Review\nLooks good!');
    expect(roomReviewTime.get(ROOM_ID)).toBe(currentNow);

    // Another user (fresh socket C) requests 4s after completion -> rejected by 5s cooldown
    const socketC = createMockSocket('sock-c', 'user-c');
    rooms.get(ROOM_ID).set(socketC.id, socketC.user);
    registerExecutionHandlers(io, socketC, { currentRoom: ROOM_ID });

    currentNow += 4000;
    await socketC.trigger('getAIReview', { roomId: ROOM_ID });
    expect(socketC.emit).toHaveBeenCalledWith(
      'AIReview',
      'Room is busy — someone just requested an AI review. Wait a moment.'
    );
    expect(mockGenerateReview).toHaveBeenCalledTimes(1);

    // After 5s cooldown elapses (fresh socket D) -> allowed
    const socketD = createMockSocket('sock-d', 'user-d');
    rooms.get(ROOM_ID).set(socketD.id, socketD.user);
    registerExecutionHandlers(io, socketD, { currentRoom: ROOM_ID });

    currentNow += 1000; // total 5000ms since completion
    mockGenerateReview.mockResolvedValue('Second review');
    await socketD.trigger('getAIReview', { roomId: ROOM_ID });
    expect(mockGenerateReview).toHaveBeenCalledTimes(2);
    expect(io.roomEmit).toHaveBeenLastCalledWith('AIReview', 'Second review');
  });

  it('releases the AI review lock into cooldown even when generateReview fails', async () => {
    setupRoomWithCode();
    const io = createMockIo();
    const socketA = createMockSocket('sock-a', 'user-a');
    const socketB = createMockSocket('sock-b', 'user-b');
    const socketC = createMockSocket('sock-c', 'user-c');
    rooms.get(ROOM_ID).set(socketA.id, socketA.user);
    rooms.get(ROOM_ID).set(socketB.id, socketB.user);
    rooms.get(ROOM_ID).set(socketC.id, socketC.user);

    registerExecutionHandlers(io, socketA, { currentRoom: ROOM_ID });
    registerExecutionHandlers(io, socketB, { currentRoom: ROOM_ID });
    registerExecutionHandlers(io, socketC, { currentRoom: ROOM_ID });

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGenerateReview.mockRejectedValueOnce(new Error('RESOURCE_EXHAUSTED quota'));
      await socketA.trigger('getAIReview', { roomId: ROOM_ID });
    } finally {
      errorSpy.mockRestore();
    }

    expect(io.roomEmit).toHaveBeenCalledWith(
      'AIReview',
      'AI review quota exceeded. Please try again later.'
    );
    expect(roomReviewTime.get(ROOM_ID)).toBe(currentNow);

    // User B is blocked during cooldown, not stuck on Infinity
    currentNow += 1000;
    await socketB.trigger('getAIReview', { roomId: ROOM_ID });
    expect(socketB.emit).toHaveBeenCalledWith(
      'AIReview',
      'Room is busy — someone just requested an AI review. Wait a moment.'
    );

    // After 5s, User C (not per-socket throttled) succeeds
    currentNow += 4000;
    mockGenerateReview.mockResolvedValueOnce('Recovered review');
    await socketC.trigger('getAIReview', { roomId: ROOM_ID });
    expect(io.roomEmit).toHaveBeenLastCalledWith('AIReview', 'Recovered review');
  });

  it('emits only to the caller on per-socket throttle and when room state is missing', async () => {
    const io = createMockIo();
    const socketA = createMockSocket('sock-a', 'user-a');
    rooms.set(ROOM_ID, new Map([[socketA.id, socketA.user]]));
    registerExecutionHandlers(io, socketA, { currentRoom: ROOM_ID });

    // Missing roomData/ydocs
    await socketA.trigger('getAIReview', { roomId: ROOM_ID });
    expect(socketA.emit).toHaveBeenCalledWith(
      'AIReview',
      'Room is not ready yet — please try again in a moment.'
    );
    expect(roomReviewTime.has(ROOM_ID)).toBe(false);
    expect(io.roomEmit).not.toHaveBeenCalled();

    // Hydrate room and trigger once, then immediately trigger again (8s per-socket throttle)
    setupRoomWithCode();
    rooms.get(ROOM_ID).set(socketA.id, socketA.user);
    mockGenerateReview.mockResolvedValue('Review 1');

    currentNow += 10_000;
    await socketA.trigger('getAIReview', { roomId: ROOM_ID });
    currentNow += 1000;
    await socketA.trigger('getAIReview', { roomId: ROOM_ID });

    expect(socketA.emit).toHaveBeenLastCalledWith(
      'AIReview',
      'Please wait a few seconds before requesting another review.'
    );
    expect(io.roomEmit).toHaveBeenCalledTimes(1);
  });

  it('keeps compileCode and getAIReview room locks independent', async () => {
    setupRoomWithCode();
    const io = createMockIo();
    const socketA = createMockSocket('sock-a', 'user-a');
    rooms.get(ROOM_ID).set(socketA.id, socketA.user);
    registerExecutionHandlers(io, socketA, { currentRoom: ROOM_ID });

    let resolveCompile;
    mockRunCode.mockReturnValue(
      new Promise((resolve) => {
        resolveCompile = resolve;
      })
    );
    mockGenerateReview.mockResolvedValue('Review while compiling');

    const compilePromise = socketA.trigger('compileCode', { roomId: ROOM_ID });
    expect(roomCompileTime.get(ROOM_ID)).toBe(Infinity);

    // AI review should still proceed independently while compileCode holds its lock
    await socketA.trigger('getAIReview', { roomId: ROOM_ID });
    expect(mockGenerateReview).toHaveBeenCalledTimes(1);
    expect(io.roomEmit).toHaveBeenCalledWith('AIReview', 'Review while compiling');

    resolveCompile({ output: '1' });
    await compilePromise;
  });

  it('cleans up roomReviewTime when empty and avoids leaking lock if room empties mid-flight', async () => {
    setupRoomWithCode();
    const io = createMockIo();
    const socketA = createMockSocket('sock-a', 'user-a');
    rooms.get(ROOM_ID).set(socketA.id, socketA.user);
    registerExecutionHandlers(io, socketA, { currentRoom: ROOM_ID });

    let resolveReview;
    mockGenerateReview.mockReturnValue(
      new Promise((resolve) => {
        resolveReview = resolve;
      })
    );

    const reviewPromise = socketA.trigger('getAIReview', { roomId: ROOM_ID });
    expect(roomReviewTime.get(ROOM_ID)).toBe(Infinity);

    // Last user leaves while Gemini is still running
    await removeUserFromRoom(io, socketA, ROOM_ID);
    expect(rooms.has(ROOM_ID)).toBe(false);
    expect(roomReviewTime.has(ROOM_ID)).toBe(false);

    // When the in-flight promise finally resolves, releaseRoomLock must not recreate the entry
    resolveReview('Late review');
    await reviewPromise;
    expect(roomReviewTime.has(ROOM_ID)).toBe(false);
  });
});
