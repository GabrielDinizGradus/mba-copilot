/**
 * "Sync from Canvas": which Canvas folders hold class slides, which copilot folder each
 * course goes to, which files are new, and the choices this browser remembers. Pure
 * functions, free of React and Next.js imports, so `node --test` runs them directly.
 */
import { cleanPath, type DocRef } from './tree-moves.ts';

export interface CanvasCourse {
  id: number;
  name: string;
  term: string | null;
  suggested_folder: string;
}

export interface CanvasFile {
  id: number;
  name: string;
  folder: string;
  size: number;
  updated_at: string;
}

/**
 * What is remembered for one course: where its files go, which Canvas folders sync, and
 * the Canvas files to leave out for good (say a before-class copy of a deck).
 */
export interface CourseChoice {
  dest: string;
  folders: string[];
  skip?: number[];
  /**
   * Every Canvas folder the course had when the choice was made. A folder that appears
   * later, looks like slides and sits next to a chosen one (say "Session 7") syncs too.
   */
  known?: string[];
  /** Switched off in this browser (kept, so the server's defaults don't switch it back on). */
  off?: boolean;
}

/** Remembered choices, keyed by Canvas course ID. */
export type SyncChoices = Record<string, CourseChoice>;

export const CANVAS_CHOICES_KEY = 'mba-copilot:canvas-sync';

// Folder names that usually hold class slides, and ones that usually hold everything else.
const SLIDE_FOLDER = /slide|lecture|class|session|deck|in-class|handout|notes|day \d|module|week/i;
const NOT_SLIDES =
  /reading|article|case|solution|problem|assignment|homework|\bhw\b|exam|quiz|seating|syllabus|chart|template|sample|practice|review|debate|project|textbook|supplement|optional|data/i;

/**
 * The Canvas folders that look like they hold class slides: a slide-like name anywhere in
 * the path, and nothing that sounds like readings, cases, problem sets or exams.
 */
export function suggestSlideFolders(files: readonly CanvasFile[]): string[] {
  const folders = [...new Set(files.map((f) => f.folder))];
  return folders.filter((folder) => SLIDE_FOLDER.test(folder) && !NOT_SLIDES.test(folder)).sort();
}

/** "Fall 26 - Negotiations" -> ["Fall 26", "negotiations"]; no term -> ["", name]. */
function splitFolderName(name: string): [string, string] {
  const match = name.match(/^((?:Spring|Summer|Fall|Winter) \d{2}) - (.+)$/);
  return match ? [match[1], match[2].toLowerCase()] : ['', name.toLowerCase()];
}

/**
 * The copilot folder a course's files go to: an existing top-level folder of the same term
 * whose course name starts the course's name (or the other way round), the longest such
 * match winning ("Business Analytics III" over "Business Analytics II"), otherwise the
 * suggested name. So files land next to the ones already uploaded by hand.
 */
export function matchExistingFolder(suggested: string, topFolders: readonly string[]): string {
  if (topFolders.includes(suggested)) return suggested;
  const [term, course] = splitFolderName(suggested);
  let best: string | null = null;
  for (const folder of topFolders) {
    const [fTerm, fCourse] = splitFolderName(folder);
    if (!term || fTerm !== term || fCourse.length < 3) continue;
    if (course.startsWith(fCourse) || fCourse.startsWith(course)) {
      if (best === null || fCourse.length > splitFolderName(best)[1].length) best = folder;
    }
  }
  return best ?? suggested;
}

/** The top-level folder names in the document list. */
export function topLevelFolders(documents: readonly DocRef[], extraFolders: readonly string[] = []): string[] {
  const names = new Set<string>();
  for (const path of [...documents.map((d) => d.filename), ...extraFolders]) {
    const slash = path.indexOf('/');
    if (slash > 0) names.add(path.slice(0, slash));
    else if (extraFolders.includes(path)) names.add(path);
  }
  return [...names].sort();
}

export interface PlannedImport {
  file: CanvasFile;
  path: string;
}

function parentOf(folder: string): string {
  const slash = folder.lastIndexOf('/');
  return slash < 0 ? '' : folder.slice(0, slash);
}

/** The folders of a course's file list (what `known` records). */
export function foldersIn(files: readonly CanvasFile[]): string[] {
  return [...new Set(files.map((f) => f.folder))].sort();
}

/**
 * Whether files in a Canvas folder sync: a chosen folder, or a folder new since the choice
 * was made that looks like slides and sits beside a chosen one. Subfolders of a chosen
 * folder don't count: they often hold readings and articles.
 */
export function folderSyncs(folder: string, choice: CourseChoice): boolean {
  if (choice.folders.includes(folder)) return true;
  if (!choice.known || choice.known.includes(folder)) return false;
  if (suggestSlideFolders([{ id: 0, name: '', folder, size: 0, updated_at: '' }]).length === 0) return false;
  const parent = parentOf(folder);
  return choice.folders.some((f) => parentOf(f) === parent);
}

/**
 * The files to import for one course: those in its chosen Canvas folders that aren't in
 * the copilot yet. A file counts as already there when a document with its name sits in
 * the destination folder, so files uploaded by hand aren't added twice.
 */
export function newFilesFor(
  files: readonly CanvasFile[],
  choice: CourseChoice,
  documents: readonly DocRef[],
): PlannedImport[] {
  const dest = cleanPath(choice.dest);
  if (dest === null || choice.off) return [];
  const have = new Set(
    documents
      .filter((d) => d.filename.startsWith(`${dest}/`))
      .map((d) => d.filename.slice(d.filename.lastIndexOf('/') + 1).toLowerCase()),
  );
  const skipped = new Set(choice.skip ?? []);
  const out: PlannedImport[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (skipped.has(file.id) || !folderSyncs(file.folder, choice)) continue;
    const path = cleanPath(`${dest}/${file.name}`);
    if (path === null) continue;
    const key = file.name.toLowerCase();
    if (have.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ file, path });
  }
  return out;
}

/** Choices from localStorage text, dropping anything malformed. */
export function parseChoices(raw: string | null): SyncChoices {
  try {
    return validChoices(JSON.parse(raw ?? '{}'));
  } catch {
    return {};
  }
}

/** The well-formed course choices in any value (from storage or the server's defaults). */
export function validChoices(parsed: unknown): SyncChoices {
  try {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SyncChoices = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as Partial<CourseChoice> | null;
      if (
        /^\d+$/.test(id) &&
        v &&
        typeof v.dest === 'string' &&
        v.dest.trim() !== '' &&
        Array.isArray(v.folders) &&
        v.folders.every((f) => typeof f === 'string')
      ) {
        const skip = Array.isArray(v.skip) ? v.skip.filter((n): n is number => Number.isInteger(n)) : [];
        const choice: CourseChoice = { dest: v.dest, folders: v.folders };
        if (skip.length > 0) choice.skip = skip;
        if (Array.isArray(v.known) && v.known.every((f) => typeof f === 'string')) choice.known = v.known;
        if (v.off === true) choice.off = true;
        out[id] = choice;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * The choices in use: this browser's own for a course when it has them, otherwise the
 * defaults saved on the server (set once, so every browser starts already set up). A
 * course switched off in this browser is stored with `off`, and stays off.
 */
export function mergeChoices(defaults: SyncChoices, local: SyncChoices): SyncChoices {
  return { ...defaults, ...local };
}

/** Add Canvas files to a course's never-again list (files unticked when adding). */
export function withSkipped(choices: SyncChoices, courseId: number, fileIds: readonly number[]): SyncChoices {
  const key = String(courseId);
  const current = choices[key];
  if (!current || fileIds.length === 0) return choices;
  const skip = [...new Set([...(current.skip ?? []), ...fileIds])];
  return { ...choices, [key]: { ...current, skip } };
}
