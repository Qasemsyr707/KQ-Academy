/* eslint-disable @typescript-eslint/no-require-imports -- Node's CommonJS test runner. */
// Regression (production, e5ae38b): after a successful LiveKit connection the classroom UI crashed with
// "No participant provided, make sure you are inside a participant context or pass the participant explicitly".
// ClassroomStatus and ReconnectingBanner render under RoomContext only — there is no ParticipantContext
// around them — so useConnectionQualityIndicator() must be given the local participant explicitly.
const assert = require('node:assert/strict');
const test = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { Room } = require('livekit-client');
const { RoomContext, useConnectionQualityIndicator } = require('@livekit/components-react');
const { loadTs } = require('./load-ts.cjs');

const { ClassroomStatus, ReconnectingBanner } = loadTs('../src/components/live/ClassroomPro.tsx');

/** Exactly what LiveRoomProvider (and <LiveKitRoom>) give the classroom: a Room, and no participant. */
const inRoom = (room, child) => React.createElement(RoomContext.Provider, { value: room }, child);

test('library contract: the quality hook throws under RoomContext alone when no participant is passed', () => {
  function Bare() { useConnectionQualityIndicator(); return null; }
  assert.throws(() => renderToStaticMarkup(inRoom(new Room(), React.createElement(Bare))), /No participant provided/);
});

test('ClassroomStatus renders inside RoomContext without a ParticipantContext', () => {
  const room = new Room();
  let html = '';
  assert.doesNotThrow(() => { html = renderToStaticMarkup(inRoom(room, React.createElement(ClassroomStatus))); });
  assert.match(html, /role="status"/);
  assert.match(html, /مشارك آخر/);
});

test('ReconnectingBanner renders inside RoomContext without a ParticipantContext', () => {
  assert.doesNotThrow(() => renderToStaticMarkup(inRoom(new Room(), React.createElement(ReconnectingBanner))));
});

test('both together, as in the studio header and body, render without a ParticipantContext', () => {
  const tree = React.createElement(React.Fragment, null, React.createElement(ClassroomStatus), React.createElement(ReconnectingBanner));
  assert.doesNotThrow(() => renderToStaticMarkup(inRoom(new Room(), tree)));
});
