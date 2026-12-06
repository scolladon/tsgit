export {
  type AuthorIdentity,
  parseAuthorScript,
  serializeAuthorScript,
} from './author-script.js';
export {
  type MergesScriptInput,
  makeScriptWithMerges,
  type ScriptCommit,
} from './merges-script.js';
export {
  buildCombinedMessage,
  type CombinedMessageEntry,
  firstCommitMessage,
} from './squash-message.js';
export {
  type FixupMessage,
  markOriginallyEmpty,
  parseRebaseTodo,
  parseRebaseTodoLines,
  type RebaseLabelLine,
  type RebaseResetLine,
  type RebaseTodoAction,
  type RebaseTodoEntry,
  type RebaseTodoLine,
  type RebaseUnsupportedLine,
  type SourcedTodoLine,
  serializeRebaseTodo,
  sourceTextOf,
  trailingOfTodo,
  withConsumedTodo,
  withTodoTail,
} from './todo.js';
export { type RebaseBackupHeader, rebaseTodoBackup } from './todo-help.js';
