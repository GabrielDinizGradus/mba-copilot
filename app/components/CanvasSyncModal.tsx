'use client';

import { CheckCircle2, ChevronDown, ChevronRight, GraduationCap, Loader2, RefreshCw, Settings2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Document } from '../types';
import {
  CANVAS_CHOICES_KEY,
  foldersIn,
  matchExistingFolder,
  mergeChoices,
  newFilesFor,
  parseChoices,
  suggestSlideFolders,
  topLevelFolders,
  validChoices,
  withSkipped,
  type CanvasCourse,
  type CanvasFile,
  type CourseChoice,
  type PlannedImport,
  type SyncChoices,
} from '@/lib/canvas';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  documents: Document[];
  folders: string[];
  /** Uploads or tree changes are running: importing waits until they finish. */
  busy: boolean;
  onImport: (items: PlannedImport[]) => void;
}

type Status = 'loading' | 'off' | 'ready' | 'error';

function loadChoices(): SyncChoices {
  try {
    return parseChoices(localStorage.getItem(CANVAS_CHOICES_KEY));
  } catch {
    return {};
  }
}

function storeChoices(choices: SyncChoices): void {
  try {
    localStorage.setItem(CANVAS_CHOICES_KEY, JSON.stringify(choices));
  } catch {
    // The choices still apply for this visit.
  }
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || data.error || `Request failed (HTTP ${res.status})`);
  return data as T;
}

/** A course syncs when it has a choice that isn't switched off and has folders ticked. */
function isActive(choice: CourseChoice | undefined): choice is CourseChoice {
  return Boolean(choice && !choice.off && choice.folders.length > 0);
}

/**
 * "Sync from Canvas": one click checks the chosen Canvas folders and lists what isn't in the
 * copilot yet ("All files are up to date!" when nothing is). The courses and folders come
 * from defaults saved on the server, changed here under "Courses & folders" and remembered by
 * this browser. Files already in the destination folder (same name) are never added again,
 * and files unticked when adding are never offered again. The Canvas token stays on the server.
 */
export default function CanvasSyncModal({ isOpen, onClose, documents, folders, busy, onImport }: Props) {
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);
  const [courses, setCourses] = useState<CanvasCourse[]>([]);
  const [defaults, setDefaults] = useState<SyncChoices>({});
  const [local, setLocal] = useState<SyncChoices>({});
  const [files, setFiles] = useState<Record<number, CanvasFile[]>>({});
  const [loadingCourse, setLoadingCourse] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [plan, setPlan] = useState<PlannedImport[] | null>(null);
  const [planCourse, setPlanCourse] = useState<Record<number, number>>({});
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [checking, setChecking] = useState(false);

  const choices = useMemo(() => mergeChoices(defaults, local), [defaults, local]);
  const topFolders = useMemo(() => topLevelFolders(documents, folders), [documents, folders]);
  // Read at check time, so a check started on open sees the latest lists.
  const filesRef = useRef<Record<number, CanvasFile[]>>({});
  const documentsRef = useRef(documents);
  useEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  const filesFor = useCallback(async (courseId: number, quiet = false): Promise<CanvasFile[]> => {
    const cached = filesRef.current[courseId];
    if (cached) return cached;
    if (!quiet) setLoadingCourse(courseId);
    try {
      const data = await getJson<{ files: CanvasFile[] }>(`/api/backend/canvas/courses/${courseId}/files`);
      filesRef.current = { ...filesRef.current, [courseId]: data.files };
      setFiles((prev) => ({ ...prev, [courseId]: data.files }));
      return data.files;
    } finally {
      if (!quiet) setLoadingCourse(null);
    }
  }, []);

  const runCheck = useCallback(
    async (list: CanvasCourse[], merged: SyncChoices) => {
      setError(null);
      setChecking(true);
      try {
        const active = list.filter((c) => isActive(merged[String(c.id)]));
        const perCourse = await Promise.all(active.map((c) => filesFor(c.id, true)));
        const all: PlannedImport[] = [];
        const owner: Record<number, number> = {};
        active.forEach((course, i) => {
          for (const item of newFilesFor(perCourse[i], merged[String(course.id)], documentsRef.current)) {
            all.push(item);
            owner[item.file.id] = course.id;
          }
        });
        setPlan(all);
        setPlanCourse(owner);
        setPicked(new Set(all.map((p) => p.file.id)));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setChecking(false);
      }
    },
    [filesFor],
  );

  // Each time the window opens: status, saved choices and courses, then check right away.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    (async () => {
      setStatus('loading');
      setError(null);
      setPlan(null);
      filesRef.current = {};
      setFiles({});
      const saved = loadChoices();
      setLocal(saved);
      try {
        const s = await getJson<{ configured: boolean }>('/api/backend/canvas/status');
        if (!s.configured) {
          if (!cancelled) setStatus('off');
          return;
        }
        const [c, d] = await Promise.all([
          getJson<{ courses: CanvasCourse[] }>('/api/backend/canvas/courses'),
          getJson<{ choices: unknown }>('/api/backend/canvas/defaults').catch(() => ({ choices: {} })),
        ]);
        if (cancelled) return;
        const serverDefaults = validChoices(d.choices);
        setCourses(c.courses);
        setDefaults(serverDefaults);
        setStatus('ready');
        const merged = mergeChoices(serverDefaults, saved);
        if (c.courses.some((course) => isActive(merged[String(course.id)]))) {
          await runCheck(c.courses, merged);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus('error');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, runCheck]);

  /** Change this browser's choices; the server's defaults stay as they are. */
  const updateLocal = useCallback((next: SyncChoices) => {
    setLocal(next);
    storeChoices(next);
  }, []);

  const setCourseChoice = (courseId: number, choice: CourseChoice) => {
    updateLocal({ ...local, [String(courseId)]: choice });
  };

  const toggleCourse = async (course: CanvasCourse) => {
    setError(null);
    const current = choices[String(course.id)];
    if (current && !current.off) {
      setCourseChoice(course.id, { ...current, off: true });
      if (expanded === course.id) setExpanded(null);
      return;
    }
    try {
      const list = await filesFor(course.id);
      if (current) {
        setCourseChoice(course.id, { ...current, off: undefined, known: foldersIn(list) });
      } else {
        setCourseChoice(course.id, {
          dest: matchExistingFolder(course.suggested_folder, topFolders),
          folders: suggestSlideFolders(list),
          known: foldersIn(list),
        });
      }
      setExpanded(course.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const expand = async (course: CanvasCourse) => {
    if (expanded === course.id) {
      setExpanded(null);
      return;
    }
    try {
      await filesFor(course.id);
      setExpanded(course.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const setChoice = (courseId: number, change: Partial<CourseChoice>) => {
    const current = choices[String(courseId)];
    if (!current) return;
    const list = filesRef.current[courseId];
    setCourseChoice(courseId, { ...current, ...change, ...(list ? { known: foldersIn(list) } : {}) });
  };

  /** Add the ticked files; the unticked ones are left out for good. */
  const addPicked = (chosen: PlannedImport[]) => {
    const left = (plan ?? []).filter((p) => !picked.has(p.file.id));
    const byCourse = new Map<number, number[]>();
    for (const p of left) {
      const courseId = planCourse[p.file.id];
      if (courseId !== undefined) byCourse.set(courseId, [...(byCourse.get(courseId) ?? []), p.file.id]);
    }
    if (byCourse.size > 0) {
      let next = { ...local };
      for (const [courseId, ids] of byCourse) {
        const key = String(courseId);
        next = withSkipped({ ...next, [key]: next[key] ?? choices[key] }, courseId, ids);
      }
      updateLocal(next);
    }
    onImport(chosen);
    onClose();
  };

  if (!isOpen) return null;

  const syncedCount = courses.filter((c) => isActive(choices[String(c.id)])).length;
  const chosenPlan = plan?.filter((p) => picked.has(p.file.id)) ?? [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
          <div className="flex items-center gap-2">
            <GraduationCap className="w-5 h-5 text-columbia-600" />
            <h2 className="text-lg font-semibold text-slate-800">Sync from Canvas</h2>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-lg transition-colors" title="Close">
            <X className="w-5 h-5 text-slate-500" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4 text-sm text-slate-700">
          {status === 'loading' && (
            <p className="flex items-center gap-2 text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" /> Talking to Canvas…
            </p>
          )}

          {status === 'off' && (
            <div className="space-y-2">
              <p>Canvas sync isn’t set up yet. It needs your own Canvas access token:</p>
              <ol className="list-decimal pl-5 space-y-1">
                <li>
                  In Canvas, open <strong>Account → Settings</strong> and click <strong>+ New Access Token</strong>.
                </li>
                <li>
                  Ask your agent to run <code className="bg-slate-100 px-1 rounded">npm run keys</code> and paste the
                  token in the <strong>Canvas</strong> box of the key page, never in a chat.
                </li>
                <li>
                  Then ask your agent to redeploy the site (<code className="bg-slate-100 px-1 rounded">npx vercel deploy --prod --yes</code>).
                </li>
              </ol>
            </div>
          )}

          {error && (
            <div role="alert" className="rounded border border-red-200 bg-red-50 p-2 text-red-700">
              {error}
            </div>
          )}

          {status === 'ready' && checking && (
            <p className="flex items-center gap-2 text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" /> Checking your Canvas folders for new files…
            </p>
          )}

          {status === 'ready' && !checking && plan === null && (
            <>
              <p className="text-slate-500">
                The ticked courses sync. For each one, the ticked Canvas folders hold the class slides, and they go to
                the copilot folder shown. Files already in that folder (same name) are never added again. Change
                anything here; this browser remembers it.
              </p>
              <ul className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                {courses.map((course) => {
                  const choice = choices[String(course.id)];
                  const list = files[course.id];
                  const open = expanded === course.id;
                  const folderCounts = list
                    ? Object.entries(
                        list.reduce<Record<string, number>>((acc, f) => {
                          acc[f.folder] = (acc[f.folder] ?? 0) + 1;
                          return acc;
                        }, {}),
                      ).sort(([a], [b]) => a.localeCompare(b))
                    : [];
                  return (
                    <li key={course.id} className="p-3">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={Boolean(choice && !choice.off)}
                          onChange={() => toggleCourse(course)}
                          disabled={loadingCourse !== null}
                          aria-label={`Sync ${course.name}`}
                        />
                        <button
                          onClick={() => expand(course)}
                          className="flex-1 flex items-center gap-1 text-left hover:text-columbia-700"
                        >
                          {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                          <span className="font-medium">{course.name}</span>
                          {course.term && <span className="text-xs text-slate-400 ml-1">{course.term}</span>}
                        </button>
                        {loadingCourse === course.id && <Loader2 className="w-4 h-4 animate-spin text-slate-400" />}
                      </div>
                      {open && list && (
                        <div className="mt-3 ml-6 space-y-3">
                          {choice && !choice.off ? (
                            <label className="block">
                              <span className="text-xs font-medium text-slate-500">Copilot folder</span>
                              <input
                                className="mt-1 w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-columbia-500"
                                value={choice.dest}
                                list="canvas-top-folders"
                                onChange={(e) => setChoice(course.id, { dest: e.target.value })}
                              />
                            </label>
                          ) : (
                            <p className="text-xs text-slate-500">Tick the course to choose its folders.</p>
                          )}
                          {folderCounts.length === 0 && (
                            <p className="text-xs text-slate-500">No files the copilot can read in this course.</p>
                          )}
                          <div className="space-y-1">
                            {folderCounts.map(([folder, count]) => (
                              <label key={folder} className="flex items-center gap-2 text-xs">
                                <input
                                  type="checkbox"
                                  disabled={!choice || choice.off}
                                  checked={Boolean(choice && !choice.off && choice.folders.includes(folder))}
                                  onChange={(e) =>
                                    choice &&
                                    setChoice(course.id, {
                                      folders: e.target.checked
                                        ? [...choice.folders, folder]
                                        : choice.folders.filter((f) => f !== folder),
                                    })
                                  }
                                />
                                <span className="truncate">{folder}</span>
                                <span className="text-slate-400">({count})</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              <datalist id="canvas-top-folders">
                {topFolders.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
            </>
          )}

          {status === 'ready' && !checking && plan !== null && (
            <>
              {plan.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-8 text-center">
                  <CheckCircle2 className="w-10 h-10 text-green-600" />
                  <p className="text-base font-medium text-slate-800">All files are up to date!</p>
                  <p className="text-xs text-slate-500">
                    Every class slide in your {syncedCount} Canvas course{syncedCount === 1 ? '' : 's'} is already in the
                    copilot.
                  </p>
                </div>
              ) : (
                <>
                  <p>
                    {plan.length} new file{plan.length === 1 ? '' : 's'} found. Untick any you don’t want (they won’t be
                    offered again), then add them.
                  </p>
                  <ul className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-80 overflow-y-auto">
                    {plan.map((p) => (
                      <li key={p.file.id} className="px-3 py-1.5">
                        <label className="flex items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={picked.has(p.file.id)}
                            onChange={(e) => {
                              const next = new Set(picked);
                              if (e.target.checked) next.add(p.file.id);
                              else next.delete(p.file.id);
                              setPicked(next);
                            }}
                          />
                          <span className="truncate">{p.path}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </div>

        {status === 'ready' && !checking && (
          <div className="flex items-center justify-between gap-3 px-6 py-4 border-t border-slate-200">
            {plan === null ? (
              <>
                <span className="text-xs text-slate-500">
                  {syncedCount} course{syncedCount === 1 ? '' : 's'} ticked
                </span>
                <button
                  onClick={() => runCheck(courses, choices)}
                  disabled={checking || syncedCount === 0}
                  className="flex items-center gap-2 px-4 py-2 bg-columbia-600 text-white rounded-lg hover:bg-columbia-700 disabled:opacity-50"
                >
                  {checking ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                  Check for new files
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={() => setPlan(null)}
                  className="flex items-center gap-2 px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  <Settings2 className="w-4 h-4" />
                  Courses &amp; folders
                </button>
                {plan.length === 0 ? (
                  <button onClick={onClose} className="px-4 py-2 bg-columbia-600 text-white rounded-lg hover:bg-columbia-700">
                    Done
                  </button>
                ) : (
                  <button
                    onClick={() => addPicked(chosenPlan)}
                    disabled={busy || chosenPlan.length === 0}
                    title={busy ? 'Wait for the current upload or change to finish' : undefined}
                    className="px-4 py-2 bg-columbia-600 text-white rounded-lg hover:bg-columbia-700 disabled:opacity-50"
                  >
                    Add {chosenPlan.length} file{chosenPlan.length === 1 ? '' : 's'}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
