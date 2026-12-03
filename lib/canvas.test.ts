import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchExistingFolder,
  mergeChoices,
  withSkipped,
  newFilesFor,
  folderSyncs,
  parseChoices,
  suggestSlideFolders,
  topLevelFolders,
  type CanvasFile,
} from './canvas.ts';

const file = (id: number, name: string, folder: string): CanvasFile => ({
  id,
  name,
  folder,
  size: 1,
  updated_at: '',
});

test('slide folders are suggested, readings, cases and exams are not', () => {
  const files = [
    file(1, 'a.pdf', 'Class Slides'),
    file(2, 'b.pdf', 'Lecture Notes/Lecture 1'),
    file(3, 'c.pdf', 'Readings'),
    file(4, 'd.pdf', 'Cases'),
    file(5, 'e.pdf', 'Problem Sets & Cases/1. Clarkson'),
    file(6, 'f.pdf', '2. In-Class Files/Session 1 (Intro + CLV)'),
    file(7, 'g.pdf', 'Review Sessions/Session 1'),
    file(8, 'h.pdf', '(top level)'),
  ];
  assert.deepEqual(suggestSlideFolders(files), [
    '2. In-Class Files/Session 1 (Intro + CLV)',
    'Class Slides',
    'Lecture Notes/Lecture 1',
  ]);
});

test('a course goes to the existing folder for it, the longest match winning', () => {
  const top = [
    'Spring 26 - Business Analytics',
    'Summer 26 - Business Analytics II',
    'Summer 26 - Business Analytics III',
    'Spring 26 - LEAD',
    'Fall 26 - AI Deployment',
  ];
  assert.equal(
    matchExistingFolder('Summer 26 - Business Analytics III: Modern AI, Deep Learning', top),
    'Summer 26 - Business Analytics III',
  );
  assert.equal(
    matchExistingFolder('Summer 26 - Business Analytics II: Foundations of AI', top),
    'Summer 26 - Business Analytics II',
  );
  assert.equal(matchExistingFolder('Spring 26 - Lead: People, Teams, Organizations', top), 'Spring 26 - LEAD');
  assert.equal(
    matchExistingFolder('Fall 26 - AI Deployment: From Feasibility to ROI', top),
    'Fall 26 - AI Deployment',
  );
  // Same name, other term: a new folder.
  assert.equal(matchExistingFolder('Fall 26 - Business Analytics', top), 'Fall 26 - Business Analytics');
  assert.equal(matchExistingFolder('CBS Python Level 1', top), 'CBS Python Level 1');
});

test('top-level folders come from document paths and saved empty folders', () => {
  const docs = [
    { id: '1', filename: 'Fall 26 - X/a.pdf' },
    { id: '2', filename: 'loose.pdf' },
    { id: '3', filename: 'Fall 26 - Y/sub/b.pdf' },
  ];
  assert.deepEqual(topLevelFolders(docs, ['Empty']), ['Empty', 'Fall 26 - X', 'Fall 26 - Y']);
});

test('only new files in the chosen folders are planned, named by the destination', () => {
  const files = [
    file(1, 'Session 1.pdf', 'Class Slides'),
    file(2, 'Session 2.pdf', 'Class Slides'),
    file(3, 'Case.pdf', 'Cases'),
    file(4, 'session 1.PDF', 'Other Slides'),
  ];
  const docs = [{ id: 'd', filename: 'Fall 26 - X/Session 1.pdf' }];
  const plan = newFilesFor(files, { dest: 'Fall 26 - X', folders: ['Class Slides', 'Other Slides'] }, docs);
  assert.deepEqual(
    plan.map((p) => [p.file.id, p.path]),
    [[2, 'Fall 26 - X/Session 2.pdf']],
  );
});

test('a blank destination plans nothing', () => {
  assert.deepEqual(newFilesFor([file(1, 'a.pdf', 'S')], { dest: ' ', folders: ['S'] }, []), []);
});

test('remembered choices survive a round trip and malformed ones are dropped', () => {
  const raw = JSON.stringify({
    '123': { dest: 'Fall 26 - X', folders: ['Class Slides'] },
    abc: { dest: 'x', folders: [] },
    '7': { dest: '', folders: [] },
    '8': { dest: 'y', folders: [1] },
  });
  assert.deepEqual(parseChoices(raw), { '123': { dest: 'Fall 26 - X', folders: ['Class Slides'] } });
  assert.deepEqual(parseChoices('not json'), {});
  assert.deepEqual(parseChoices(null), {});
});

test('skipped Canvas files are never planned again', () => {
  const files = [file(1, 'Lec 1.pdf', 'Lectures'), file(2, 'Lec 1_before_class.pdf', 'Lectures')];
  const plan = newFilesFor(files, { dest: 'X', folders: ['Lectures'], skip: [2] }, []);
  assert.deepEqual(plan.map((p) => p.file.id), [1]);
});

test("this browser's choices win over the server defaults, and skips accumulate", () => {
  const defaults = { '1': { dest: 'A', folders: ['S'] }, '2': { dest: 'B', folders: ['T'] } };
  const local = { '2': { dest: 'B2', folders: [] } };
  assert.deepEqual(mergeChoices(defaults, local), { '1': { dest: 'A', folders: ['S'] }, '2': { dest: 'B2', folders: [] } });
  const once = withSkipped(defaults, 1, [5, 6]);
  assert.deepEqual(withSkipped(once, 1, [6, 7])['1'].skip, [5, 6, 7]);
  assert.equal(withSkipped(defaults, 9, [1]), defaults);
});

test('skip lists keep only whole numbers', () => {
  assert.deepEqual(parseChoices(JSON.stringify({ '1': { dest: 'A', folders: [], skip: [3, 'x', 4.5] } })), {
    '1': { dest: 'A', folders: [], skip: [3] },
  });
});

test('a course switched off plans nothing and stays off through a round trip', () => {
  const choice = { dest: 'X', folders: ['Lectures'], off: true };
  assert.deepEqual(newFilesFor([file(1, 'a.pdf', 'Lectures')], choice, []), []);
  assert.deepEqual(parseChoices(JSON.stringify({ '1': choice }))['1'], choice);
  assert.equal(mergeChoices({ '1': { dest: 'X', folders: ['Lectures'] } }, { '1': choice })['1'].off, true);
});

test('new session folders beside the chosen ones sync; ones that existed and were left out do not', () => {
  const choice = {
    dest: 'X',
    folders: ['Session 1 - Intro', 'Session 2 - Agents'],
    known: ['Session 1 - Intro', 'Session 2 - Agents', 'Session 0 - Prework', 'Readings'],
  };
  assert.equal(folderSyncs('Session 3 - Roles', choice), true);
  assert.equal(folderSyncs('Session 0 - Prework', choice), false);
  assert.equal(folderSyncs('Session 4 Readings', choice), false);
  assert.equal(folderSyncs('Lectures/Session 3', choice), false);
  assert.equal(folderSyncs('Session 1 - Intro/Articles', choice), false);
  assert.equal(folderSyncs('Session 3 - Roles', { ...choice, known: undefined }), false);
});
