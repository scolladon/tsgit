export type WorkFiles = Readonly<Record<string, string | undefined>>;

export interface NamedLabels {
  readonly files: WorkFiles;
  /** Per file that holds a labelled marker, its labels in file order. */
  readonly labels: Readonly<Record<string, ReadonlyArray<string>>>;
}

export const NORMALISED_SUFFIX = 'XXXXXX';

const MARKER_LINE = /^(?:<{7}|\|{7}|>{7})(?: .*)?$/gm;
const LABELLED_MARKER = /^(<{7}|\|{7}|>{7}) \.merge_file_([A-Za-z0-9]{6})$/;
const ANY_LABEL = /\.merge_file_[A-Za-z0-9]+/g;

const markerLinesOf = (content: string): ReadonlyArray<string> => content.match(MARKER_LINE) ?? [];

const labelOf = (name: string, line: string): string => {
  const matched = LABELLED_MARKER.exec(line);
  if (matched === null) {
    throw new Error(`${name}: marker line ${JSON.stringify(line)} is not a .merge_file_ label`);
  }
  return `.merge_file_${matched[2]}`;
};

const normalise = (content: string): string =>
  content.replace(
    new RegExp(MARKER_LINE.source, 'gm'),
    (line) => `${line.slice(0, 7)} .merge_file_${NORMALISED_SUFFIX}`,
  );

const labelsInFile = (name: string, body: string): ReadonlyArray<string> =>
  markerLinesOf(body).map((line) => labelOf(name, line));

const KIND_PREFIX = /^(?:plain|exec|link) /;

const splitKind = (onDisk: string): readonly [string, string] => {
  const kind = KIND_PREFIX.exec(onDisk)?.[0] ?? '';
  return [kind, onDisk.slice(kind.length)];
};

/** git's one-file merge labels are mkstemp names: only their six random characters are normalised. */
export const withMergeFileLabelsNamed = (files: WorkFiles): NamedLabels => {
  const named: Record<string, string | undefined> = {};
  const labels: Record<string, ReadonlyArray<string>> = {};
  for (const [name, onDisk] of Object.entries(files)) {
    if (onDisk === undefined) {
      named[name] = undefined;
      continue;
    }
    const [kind, body] = splitKind(onDisk);
    const found = labelsInFile(name, body);
    if (found.length > 0) labels[name] = found;
    named[name] = kind + normalise(body);
  }
  return { files: named, labels };
};

/** Every `.merge_file_` label any file holds, for a row where git writes none. */
export const mergeFileLabelsOf = (files: WorkFiles): ReadonlyArray<string> =>
  Object.values(files).flatMap((onDisk) => onDisk?.match(ANY_LABEL) ?? []);
