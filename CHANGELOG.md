# Changelog

## [7.0.0](https://github.com/scolladon/tsgit/compare/v6.0.0...v7.0.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **browser:** create a lock file exclusively and rename in one step, as git does ([#393](https://github.com/scolladon/tsgit/issues/393))
* **mv:** move a submodule as git does ([#392](https://github.com/scolladon/tsgit/issues/392))
* **config:** take the config lock on every write, as git does ([#391](https://github.com/scolladon/tsgit/issues/391))
* **paths:** accept a control character in a file name, as git does ([#390](https://github.com/scolladon/tsgit/issues/390))
* **cherry-pick:** keep the bytes of the message a pick copies, as git does ([#388](https://github.com/scolladon/tsgit/issues/388))
* **add:** refuse an index it cannot read instead of replacing it ([#386](https://github.com/scolladon/tsgit/issues/386))
* **sparse-checkout:** refuse the cone arguments git refuses ([#384](https://github.com/scolladon/tsgit/issues/384))
* **fs:** reach a file whose name is not UTF-8 on Linux, as git does ([#383](https://github.com/scolladon/tsgit/issues/383))
* **refs:** keep the bytes of a ref name that is not UTF-8, as git does ([#381](https://github.com/scolladon/tsgit/issues/381))
* **reflog:** keep the bytes of a reflog entry that is not UTF-8, as git does ([#380](https://github.com/scolladon/tsgit/issues/380))
* **rebase:** write the stopped commit's patch file as git does ([#378](https://github.com/scolladon/tsgit/issues/378))
* **merge:** size the ids written to disk as git does, and keep the user's commits on abort ([#376](https://github.com/scolladon/tsgit/issues/376))
* **merge:** clear a directory of ignored files at a conflict path, and leave git's stop state ([#375](https://github.com/scolladon/tsgit/issues/375))
* **merge:** settle a rename against a type change or a directory as git does ([#374](https://github.com/scolladon/tsgit/issues/374))
* **reset:** refuse a forced reset over a flagged file that is not up to date, as git does ([#373](https://github.com/scolladon/tsgit/issues/373))
* **merge:** merge several merge bases into a virtual base, as git's ort does ([#372](https://github.com/scolladon/tsgit/issues/372))
* **merge:** settle blob and mode separately, and leave unchanged conflicted files alone ([#371](https://github.com/scolladon/tsgit/issues/371))
* **rebase:** replay todo commits outside the rebased range and refuse a faulty todo where git dies ([#366](https://github.com/scolladon/tsgit/issues/366))
* **rebase:** fire the commit hooks on every sequencer pick and recreated merge, as git does ([#364](https://github.com/scolladon/tsgit/issues/364))
* **rebase:** recreate an octopus under rebaseMerges and fire the sequencer's commit hooks, as git does ([#363](https://github.com/scolladon/tsgit/issues/363))
* **push:** run pre-push when nothing moves and refuse an ambiguous source, as git does ([#362](https://github.com/scolladon/tsgit/issues/362))
* **rebase:** stop an interactive rebase at a pick that became empty, as git does ([#360](https://github.com/scolladon/tsgit/issues/360))
* **status:** read diff config per command class and pair status renames, as git does ([#359](https://github.com/scolladon/tsgit/issues/359))
* **ignore:** apply git's leading-directory rule and parse isIgnored queries as git does ([#355](https://github.com/scolladon/tsgit/issues/355))
* **sparse-checkout:** clear the skip-worktree bit of present files as git does ([#352](https://github.com/scolladon/tsgit/issues/352))
* **add:** honour core.fileMode = false and git's stat rules as git does ([#351](https://github.com/scolladon/tsgit/issues/351))
* **mv:** move a directory in one rename and match git mv's refusals and skips ([#350](https://github.com/scolladon/tsgit/issues/350))
* **checkout:** leave what stands at a gitlink's path as git does ([#348](https://github.com/scolladon/tsgit/issues/348))
* **checkout:** create and switch branches from an unborn HEAD as git does ([#347](https://github.com/scolladon/tsgit/issues/347))
* **sparse-checkout:** read and write the sparse keys in config.worktree as git does ([#345](https://github.com/scolladon/tsgit/issues/345))

### Features

* **checkout:** create the tracking branch a bare name guesses, as git does ([#357](https://github.com/scolladon/tsgit/issues/357)) ([6a788fc](https://github.com/scolladon/tsgit/commit/6a788fc2dde111b64b9ef4ccf289e2ac2d4bd125))
* **rebase:** stop an interactive rebase at a pick that became empty, as git does ([#360](https://github.com/scolladon/tsgit/issues/360)) ([713fe38](https://github.com/scolladon/tsgit/commit/713fe38a96f6290c70990dec74a606ccfb47c006))
* **status:** read diff config per command class and pair status renames, as git does ([#359](https://github.com/scolladon/tsgit/issues/359)) ([2209289](https://github.com/scolladon/tsgit/commit/22092892f6b6ab5f02ed1ebd5e6c76b412206c23))


### Bug Fixes

* **adapters:** refuse NOT_A_DIRECTORY when writeExclusive meets a file parent on every platform ([#358](https://github.com/scolladon/tsgit/issues/358)) ([a9c5bcd](https://github.com/scolladon/tsgit/commit/a9c5bcd5f97344f2cb1950b662f2a75d474dc96f))
* **add:** honour core.fileMode = false and git's stat rules as git does ([#351](https://github.com/scolladon/tsgit/issues/351)) ([ac03712](https://github.com/scolladon/tsgit/commit/ac0371224a49f16c2195f5ef64c2ca4a08cbf204))
* **add:** refuse an index it cannot read instead of replacing it ([#386](https://github.com/scolladon/tsgit/issues/386)) ([7ce6226](https://github.com/scolladon/tsgit/commit/7ce62268a6ca9ee369215caca7da442026fb9fe0))
* **browser:** create a lock file exclusively and rename in one step, as git does ([#393](https://github.com/scolladon/tsgit/issues/393)) ([f50a22f](https://github.com/scolladon/tsgit/commit/f50a22fb9ac670c8b017c5dec5e3ce45603c617f))
* **checkout:** create and switch branches from an unborn HEAD as git does ([#347](https://github.com/scolladon/tsgit/issues/347)) ([243a2f1](https://github.com/scolladon/tsgit/commit/243a2f1145475ac5a0f54d995fa90894afa020a4))
* **checkout:** displace occupants in a forced write's way and refuse as git does across callers ([#331](https://github.com/scolladon/tsgit/issues/331)) ([fb6bc5b](https://github.com/scolladon/tsgit/commit/fb6bc5b030805f1f498f7382b91bf89d017d2814))
* **checkout:** leave what stands at a gitlink's path as git does ([#348](https://github.com/scolladon/tsgit/issues/348)) ([48a7488](https://github.com/scolladon/tsgit/commit/48a7488e8e7175e4c25b0a19831cb9525790559d))
* **checkout:** rewrite stale entries on a forced checkout and across git's one-way-merge callers ([#332](https://github.com/scolladon/tsgit/issues/332)) ([23ff6c1](https://github.com/scolladon/tsgit/commit/23ff6c1ec8a3d1c1059b3f7acdec9979b8ea579c))
* **cherry-pick:** keep the bytes of the message a pick copies, as git does ([#388](https://github.com/scolladon/tsgit/issues/388)) ([f833bab](https://github.com/scolladon/tsgit/commit/f833bab4af85dd9bc4c3fb576141b58397106762))
* **config:** take the config lock on every write, as git does ([#391](https://github.com/scolladon/tsgit/issues/391)) ([34c69bc](https://github.com/scolladon/tsgit/commit/34c69bcf8cda874c192ca71db2d5aace93f1957a))
* follow git 2.56 across fsck, midx, stash, gitlink, gc and merge-base, and pin CI to 2.56 ([#335](https://github.com/scolladon/tsgit/issues/335)) ([071d8e4](https://github.com/scolladon/tsgit/commit/071d8e480f5a38bdc321f7c5a5fde1479986a4fb))
* **fsck:** read dotgit alias names through git's UTF-8 reader so a rejected byte or a slash ends the name ([#338](https://github.com/scolladon/tsgit/issues/338)) ([adf96e8](https://github.com/scolladon/tsgit/commit/adf96e8f5f4daa098df8ee1a50f9c0a0b1e40cd6))
* **fsck:** report broken ref chains and unreadable ref files as git does, and read loose refs with git's grammar ([#336](https://github.com/scolladon/tsgit/issues/336)) ([751166b](https://github.com/scolladon/tsgit/commit/751166b575fa30856683e451e09f4771b576526a))
* **fs:** reach a file whose name is not UTF-8 on Linux, as git does ([#383](https://github.com/scolladon/tsgit/issues/383)) ([3b25be8](https://github.com/scolladon/tsgit/commit/3b25be888358464023873837ab8db2faa283ae61))
* **grep:** decide binary from the diff attribute and its driver as git does ([#344](https://github.com/scolladon/tsgit/issues/344)) ([4a49607](https://github.com/scolladon/tsgit/commit/4a49607ebc5f3f8135ae7f32fe4bb95ee2272ae2))
* **grep:** grep a blob when the target rev resolves to one ([#343](https://github.com/scolladon/tsgit/issues/343)) ([4a7baf8](https://github.com/scolladon/tsgit/commit/4a7baf8648a4c3d8a22569b9c4c4db13f2f56f7d))
* **ignore:** apply git's leading-directory rule and parse isIgnored queries as git does ([#355](https://github.com/scolladon/tsgit/issues/355)) ([e95e065](https://github.com/scolladon/tsgit/commit/e95e0652b31b57b5713641cbf705e3ec9657d623))
* **ignore:** match bracket expressions, escapes and core.ignorecase as git's wildmatch does ([#353](https://github.com/scolladon/tsgit/issues/353)) ([f4b098b](https://github.com/scolladon/tsgit/commit/f4b098b31cdebb459dc4a8a6e22cd8fe4ef84505))
* **ignore:** read ignore files whose lines end in CRLF, as git does ([#387](https://github.com/scolladon/tsgit/issues/387)) ([a7fd43e](https://github.com/scolladon/tsgit/commit/a7fd43e1e848107dcc591ac13b5d041538ad1da1))
* **index:** compare stat data by whole seconds and the configured fields as git does ([#354](https://github.com/scolladon/tsgit/issues/354)) ([1fb5a4d](https://github.com/scolladon/tsgit/commit/1fb5a4d5ed060833f4cfc76ab1d1533788399959))
* **merge:** clear a directory of ignored files at a conflict path, and leave git's stop state ([#375](https://github.com/scolladon/tsgit/issues/375)) ([dd216dc](https://github.com/scolladon/tsgit/commit/dd216dcfb0ee604d68e14899f5da9ed20015ef90))
* **merge:** merge several merge bases into a virtual base, as git's ort does ([#372](https://github.com/scolladon/tsgit/issues/372)) ([10fb92f](https://github.com/scolladon/tsgit/commit/10fb92f9bd2d98b9c8195dcf91752e863f888793))
* **merge:** settle a rename against a type change or a directory as git does ([#374](https://github.com/scolladon/tsgit/issues/374)) ([cfb53d3](https://github.com/scolladon/tsgit/commit/cfb53d398760b6d3e73f472d407c835e97483583))
* **merge:** settle blob and mode separately, and leave unchanged conflicted files alone ([#371](https://github.com/scolladon/tsgit/issues/371)) ([2782e4a](https://github.com/scolladon/tsgit/commit/2782e4ab8ed412b79684cf20eb92d921f6c8435d))
* **merge:** size the ids written to disk as git does, and keep the user's commits on abort ([#376](https://github.com/scolladon/tsgit/issues/376)) ([41c415e](https://github.com/scolladon/tsgit/commit/41c415e478aac2346ffcecee387cffa25ee196dc))
* **mv:** move a directory in one rename and match git mv's refusals and skips ([#350](https://github.com/scolladon/tsgit/issues/350)) ([a23c92e](https://github.com/scolladon/tsgit/commit/a23c92ecf33e96f2120ab2b40037e084df982bc3))
* **mv:** move a submodule as git does ([#392](https://github.com/scolladon/tsgit/issues/392)) ([e3902c5](https://github.com/scolladon/tsgit/commit/e3902c5939e7e7ce57640b458c32f564eeecb1c5))
* **objects:** keep the bytes of a commit that is not UTF-8, and convert its text as git does ([#379](https://github.com/scolladon/tsgit/issues/379)) ([5bc57f2](https://github.com/scolladon/tsgit/commit/5bc57f2438003f51c2d52048b1ee8ad7739c43b0))
* **paths:** accept a control character in a file name, as git does ([#390](https://github.com/scolladon/tsgit/issues/390)) ([a4d4713](https://github.com/scolladon/tsgit/commit/a4d47131d6cb0c216264ec64a26baa40820ca8f7))
* **pathspec:** match pathspecs with git's glob dialect and refuse unmatched globs atomically ([#326](https://github.com/scolladon/tsgit/issues/326)) ([8438d4f](https://github.com/scolladon/tsgit/commit/8438d4f080f0037347a344fb929351e477c1fad3))
* **pathspec:** stop refusing long pathspecs and long working-tree paths git accepts ([#346](https://github.com/scolladon/tsgit/issues/346)) ([3615a9e](https://github.com/scolladon/tsgit/commit/3615a9e9549e11f578adf349571eb49e546d1233))
* **push:** accept the matching refspec : and +:, as git does ([#365](https://github.com/scolladon/tsgit/issues/365)) ([c3f6758](https://github.com/scolladon/tsgit/commit/c3f67588149991842c8c0b88940af6c9efff6e3f))
* **push:** run pre-push when nothing moves and refuse an ambiguous source, as git does ([#362](https://github.com/scolladon/tsgit/issues/362)) ([978a838](https://github.com/scolladon/tsgit/commit/978a838e8ebeb8bcab7dc546762042d8acc197b4))
* **rebase:** back up git's generated pick todo and mark empty-by-origin commits, as git does ([#361](https://github.com/scolladon/tsgit/issues/361)) ([d3c6876](https://github.com/scolladon/tsgit/commit/d3c687602f12a17d5b2f6a55a0a4781ac991249c))
* **rebase:** fire the commit hooks on every sequencer pick and recreated merge, as git does ([#364](https://github.com/scolladon/tsgit/issues/364)) ([92a8f74](https://github.com/scolladon/tsgit/commit/92a8f74dbb21d3b06961fc8a1f257b882c333226))
* **rebase:** recreate an octopus under rebaseMerges and fire the sequencer's commit hooks, as git does ([#363](https://github.com/scolladon/tsgit/issues/363)) ([ba5d3e8](https://github.com/scolladon/tsgit/commit/ba5d3e82deb402627051e7e9774e2a01b2290f3d))
* **rebase:** replay todo commits outside the rebased range and refuse a faulty todo where git dies ([#366](https://github.com/scolladon/tsgit/issues/366)) ([d16e789](https://github.com/scolladon/tsgit/commit/d16e789ae103ef99ae0e46f396222922468f961d))
* **rebase:** write the stopped commit's patch file as git does ([#378](https://github.com/scolladon/tsgit/issues/378)) ([b5b5698](https://github.com/scolladon/tsgit/commit/b5b5698677832de40606b4e9200bf14bc86b669e))
* **reflog:** keep the bytes of a reflog entry that is not UTF-8, as git does ([#380](https://github.com/scolladon/tsgit/issues/380)) ([2c24c18](https://github.com/scolladon/tsgit/commit/2c24c1848a7e5df838fdac76b0fc4e18986be49f))
* **refs:** keep the bytes of a ref name that is not UTF-8, as git does ([#381](https://github.com/scolladon/tsgit/issues/381)) ([c765312](https://github.com/scolladon/tsgit/commit/c765312bddb3dd53c408df5414b2a6507b787f70))
* **refs:** walk every worktree's ref store in fsck and route the main-worktree/ and worktrees/&lt;id&gt;/ namespace on reads and writes ([#339](https://github.com/scolladon/tsgit/issues/339)) ([45ad1d9](https://github.com/scolladon/tsgit/commit/45ad1d9776ed9a2b078ca3b90c67509c7a434572))
* **reset:** refuse a forced reset over a flagged file that is not up to date, as git does ([#373](https://github.com/scolladon/tsgit/issues/373)) ([7652ee5](https://github.com/scolladon/tsgit/commit/7652ee5101972dde66bd5048ce5f0bfcbe4530d0))
* **rev-list:** walk the range under maxCount 0 when a commit is excluded ([#342](https://github.com/scolladon/tsgit/issues/342)) ([f307051](https://github.com/scolladon/tsgit/commit/f307051ddb6474667a2f886073d03033d7ecc4a9))
* **rev-parse:** refuse a corrupt first candidate and skip an unreadable object fanout as git does ([#337](https://github.com/scolladon/tsgit/issues/337)) ([a091b53](https://github.com/scolladon/tsgit/commit/a091b5331f5d43d7c748906ff1c860d51a7d1791))
* **sequencer:** leave out-of-pattern paths skip-worktree under sparse checkout as git does ([#349](https://github.com/scolladon/tsgit/issues/349)) ([314c5bc](https://github.com/scolladon/tsgit/commit/314c5bc79856993050705aa6a548dbd298f3bc26))
* **sparse-checkout:** clear the skip-worktree bit of present files as git does ([#352](https://github.com/scolladon/tsgit/issues/352)) ([f77dbba](https://github.com/scolladon/tsgit/commit/f77dbbaaf089d301ea47db9e68f69e5af7dae7a3))
* **sparse-checkout:** read and write the sparse keys in config.worktree as git does ([#345](https://github.com/scolladon/tsgit/issues/345)) ([92912f7](https://github.com/scolladon/tsgit/commit/92912f7f6780c4ff2d657f5096e6663cb9821a8a))
* **sparse-checkout:** refuse the cone arguments git refuses ([#384](https://github.com/scolladon/tsgit/issues/384)) ([d372b3d](https://github.com/scolladon/tsgit/commit/d372b3dcc0b21a2096f953608bcc611bb3218f32))
* **stash:** follow git's apply order, patch-rule index judge, clean -d and gitlink paths on push ([#333](https://github.com/scolladon/tsgit/issues/333)) ([b105fcd](https://github.com/scolladon/tsgit/commit/b105fcd0b237d2c9d5343cca83f320c9e3bb72b2))
* **status:** judge a gitlink by its checkout as git does, in status, rm, stash and the sequencer ([#330](https://github.com/scolladon/tsgit/issues/330)) ([4899565](https://github.com/scolladon/tsgit/commit/4899565f3a1a259d7fe55db882c4a813c628ce23))


### Documentation

* **backlog:** add a filing bar and move below-bar divergences to a ledger ([#341](https://github.com/scolladon/tsgit/issues/341)) ([b9c4b52](https://github.com/scolladon/tsgit/commit/b9c4b5232d28806178e2801774cc57d5cad605d2))
* **backlog:** file 32.38–32.42, proven by git 2.55 twin probes ([#329](https://github.com/scolladon/tsgit/issues/329)) ([95704e7](https://github.com/scolladon/tsgit/commit/95704e7db12726180d155091d5b7feb7b79f25f5))
* **backlog:** strike 32.115 in the rows that name it ([#389](https://github.com/scolladon/tsgit/issues/389)) ([0eb436c](https://github.com/scolladon/tsgit/commit/0eb436c7126e2e9d6897d9fae327c6cd10f6978f))
* **backlog:** strike 32.30, delivered by [#326](https://github.com/scolladon/tsgit/issues/326) ([#328](https://github.com/scolladon/tsgit/issues/328)) ([36a8b9b](https://github.com/scolladon/tsgit/commit/36a8b9b7d66e4442618d510e127ff27bdcba31b5))
* let a craft sub-agent commit on the targeted gate ([#382](https://github.com/scolladon/tsgit/issues/382)) ([dfe93c1](https://github.com/scolladon/tsgit/commit/dfe93c17b97af1fc4ba71ed0e6c291bfbaead647))
* name git as the reference and settle the filing cap without a question ([7d411c5](https://github.com/scolladon/tsgit/commit/7d411c52b108bec303ebe1edc0a200128d3ca6b2))
* **performance:** refresh the published numbers from the 8 December nightly ([#370](https://github.com/scolladon/tsgit/issues/370)) ([a74da59](https://github.com/scolladon/tsgit/commit/a74da591743c5c1e784abca0258607607e08c50e))
* replace the ADR corpus with a rulings register and resize the release order ([#367](https://github.com/scolladon/tsgit/issues/367)) ([e2ae76a](https://github.com/scolladon/tsgit/commit/e2ae76adeeb94bc5b9bc5b74c45926a2a91518b9))

## [6.0.0](https://github.com/scolladon/tsgit/compare/v5.0.0...v6.0.0) (2026-10-21)


### ⚠ BREAKING CHANGES

* **gc:** refuse a size-lying loose object before any durable write, as git's gc does ([#324](https://github.com/scolladon/tsgit/issues/324))
* **pack:** read delta chains of any depth, as git does, and remove DELTA_CHAIN_TOO_DEEP ([#323](https://github.com/scolladon/tsgit/issues/323))
* **file-system:** take a creation mode on write and resolve the written stat

### Features

* **add:** record resolve-undo for the conflicts add resolves ([785fadf](https://github.com/scolladon/tsgit/commit/785fadfc5c726a4ca911687379d207657de5bb33))
* **commit:** refresh index stats, exclude intent-to-add entries and write the index before the pre-commit hook like git ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **eol:** line-ending conversion — core.autocrlf, core.eol, core.safecrlf, text/eol/ident attributes and renormalize ([5a1ebe0](https://github.com/scolladon/tsgit/commit/5a1ebe055e89e5a16f84b4b206069843ccd2a76c))
* **file-system:** take a creation mode on write and resolve the written stat ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **rm:** record resolve-undo and run during a pending operation like git ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **status:** refresh the index under the optional lock and keep its extensions ([#317](https://github.com/scolladon/tsgit/issues/317)) ([7337e22](https://github.com/scolladon/tsgit/commit/7337e22ef50d1a5ab7282d42b714c92e49d8a9e7))


### Bug Fixes

* **add:** drop the entries a replaced directory or file leaves behind ([785fadf](https://github.com/scolladon/tsgit/commit/785fadfc5c726a4ca911687379d207657de5bb33))
* **add:** keep every stage of the unmerged paths add does not stage ([785fadf](https://github.com/scolladon/tsgit/commit/785fadfc5c726a4ca911687379d207657de5bb33))
* **add:** stage an unmerged path an exact exclusion names when another element covers it ([785fadf](https://github.com/scolladon/tsgit/commit/785fadfc5c726a4ca911687379d207657de5bb33))
* **add:** stage the removal of a path beneath a regular file ([785fadf](https://github.com/scolladon/tsgit/commit/785fadfc5c726a4ca911687379d207657de5bb33))
* **checkout:** carry working-tree changes across a branch switch like git's two-way merge ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **checkout:** create files with git's mode under the process umask ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **checkout:** verify sparse-excluded entries before any write ([c648b61](https://github.com/scolladon/tsgit/commit/c648b61f71d61da5477eb6361794d03348e61cd2))
* **gc:** refuse a size-lying loose object before any durable write, as git's gc does ([#324](https://github.com/scolladon/tsgit/issues/324)) ([df1a629](https://github.com/scolladon/tsgit/commit/df1a62900ecebedad345c1c1f07abbabbcc026f2))
* **index:** keep index entry paths byte-exact through every write ([#318](https://github.com/scolladon/tsgit/issues/318)) ([0f8d0b1](https://github.com/scolladon/tsgit/commit/0f8d0b169790a373cded6a821b79b15c6e742a4b))
* **index:** repair the cache-tree on every unpack_trees-class writer like git ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **pack:** read delta chains of any depth, as git does, and remove DELTA_CHAIN_TOO_DEEP ([#323](https://github.com/scolladon/tsgit/issues/323)) ([ce45279](https://github.com/scolladon/tsgit/commit/ce45279ee247dbf5f5b71ff20ec3f8b98ecfe4bd))
* **path-validator:** refuse every backslash on index write under windows path syntax like git for windows ([c648b61](https://github.com/scolladon/tsgit/commit/c648b61f71d61da5477eb6361794d03348e61cd2))
* **repository:** apply git for windows' index path rules on a windows host whatever the filesystem ([c648b61](https://github.com/scolladon/tsgit/commit/c648b61f71d61da5477eb6361794d03348e61cd2))
* **sequencer:** write the updated cache-tree and refresh stats on continue like git ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **verify-path:** admit a .git alias behind a component-leading backslash like git ([c648b61](https://github.com/scolladon/tsgit/commit/c648b61f71d61da5477eb6361794d03348e61cd2))
* **verify-path:** refuse .gitmodules symlink aliases behind a backslash like git ([c648b61](https://github.com/scolladon/tsgit/commit/c648b61f71d61da5477eb6361794d03348e61cd2))


### Performance

* **add:** stat each literal path once and stage literals through the shared pool ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **commit:** maintain the cache-tree at O(change) and reuse valid nodes without freshening like git ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))
* **object:** drop the per-write fanout mkdir ([bfbca75](https://github.com/scolladon/tsgit/commit/bfbca7589d4b5789c9c7021742c871795e7b21bb))


### Documentation

* **backlog:** mark [#309](https://github.com/scolladon/tsgit/issues/309) shipped in [#314](https://github.com/scolladon/tsgit/issues/314) ([15d5df6](https://github.com/scolladon/tsgit/commit/15d5df65d17ef3bcc0682c5d2b8712d8c51f579d))
* **backlog:** mark 31.4 run 1 shipped in [#317](https://github.com/scolladon/tsgit/issues/317) ([732b617](https://github.com/scolladon/tsgit/commit/732b617254dfb9abaa8c0e49a75756b385d2d68f))
* **backlog:** mark 32.6 shipped in [#316](https://github.com/scolladon/tsgit/issues/316) ([c38b045](https://github.com/scolladon/tsgit/commit/c38b045a1e3687265d6acfd5e1c289ed42f00902))
* **backlog:** strike [#321](https://github.com/scolladon/tsgit/issues/321) in the release-order prose ([eba4e3f](https://github.com/scolladon/tsgit/commit/eba4e3f53cc078f9d687bb7b9c750fe400ee7eb7))
* **backlog:** strike 32.31, delivered by [#318](https://github.com/scolladon/tsgit/issues/318) ([#325](https://github.com/scolladon/tsgit/issues/325)) ([b7651d2](https://github.com/scolladon/tsgit/commit/b7651d2eb9024dcca8bfbda0516fcd63f4f620da))

## [5.0.0](https://github.com/scolladon/tsgit/compare/v4.0.0...v5.0.0) (2026-10-12)


### ⚠ BREAKING CHANGES

* read objects through objects/info/alternates as git does ([#313](https://github.com/scolladon/tsgit/issues/313))
* **diff:** pair renames, score similarity and diff lines like git, and read loose objects in git's tiers ([#305](https://github.com/scolladon/tsgit/issues/305))
* serve cheap Node file calls synchronously and read cold packs the way git does ([#304](https://github.com/scolladon/tsgit/issues/304))
* size the session caches, cut the per-command floor, and follow git on refs, reflogs and config ([#301](https://github.com/scolladon/tsgit/issues/301))

### Features

* export emptyTreeOid and the hash configs as runtime values from the node entry ([20d13e9](https://github.com/scolladon/tsgit/commit/20d13e9f44c6a1644c5892e553c0f72ba11a3a5e))
* **history:** prune the object closure and route the history walks through the commit-graph ([be57e0c](https://github.com/scolladon/tsgit/commit/be57e0cce13699610ef06bf531dc64ac9e2ee385))
* read objects through objects/info/alternates as git does ([#313](https://github.com/scolladon/tsgit/issues/313)) ([511d2f4](https://github.com/scolladon/tsgit/commit/511d2f4e07912a07c07d60a715450c9e78a9ec98))
* serve cheap Node file calls synchronously and read cold packs the way git does ([#304](https://github.com/scolladon/tsgit/issues/304)) ([79fb9bd](https://github.com/scolladon/tsgit/commit/79fb9bd745bf44ee09f2b2fba7b2aed825185b4d))
* size the session caches, cut the per-command floor, and follow git on refs, reflogs and config ([#301](https://github.com/scolladon/tsgit/issues/301)) ([8a56d98](https://github.com/scolladon/tsgit/commit/8a56d98a6d06695925f11964eb88379d3ca7e406))


### Bug Fixes

* **diff:** pair renames, score similarity and diff lines like git, and read loose objects in git's tiers ([#305](https://github.com/scolladon/tsgit/issues/305)) ([a6b1988](https://github.com/scolladon/tsgit/commit/a6b198849c8d5865db4a47a1e6c32630652d8a45))
* **repository:** read a caller-supplied fs the POSIX way, not the host's ([20d13e9](https://github.com/scolladon/tsgit/commit/20d13e9f44c6a1644c5892e553c0f72ba11a3a5e))


### Performance

* **bench:** measure native modules, not the module runner or node's type stripper ([#312](https://github.com/scolladon/tsgit/issues/312)) ([208dd2e](https://github.com/scolladon/tsgit/commit/208dd2ee8368827ceda03108952d805900f42def))


### Documentation

* **backlog:** mark [#302](https://github.com/scolladon/tsgit/issues/302) and the racy-clean smudge shipped in [#313](https://github.com/scolladon/tsgit/issues/313) ([bf1ca8e](https://github.com/scolladon/tsgit/commit/bf1ca8e3099a7da4afc10afa64246fa5a338f6cf))
* **backlog:** mark [#309](https://github.com/scolladon/tsgit/issues/309) as this PR ([20d13e9](https://github.com/scolladon/tsgit/commit/20d13e9f44c6a1644c5892e553c0f72ba11a3a5e))
* retarget CLAUDE.md at craft and extract property-testing guidance ([5ac1a17](https://github.com/scolladon/tsgit/commit/5ac1a1707f67cd027629849921ec4f17abb4659f))

## [4.0.0](https://github.com/scolladon/tsgit/compare/v3.6.0...v4.0.0) (2026-09-10)


### ⚠ BREAKING CHANGES

* **pack:** order delta candidates by git's name hash and match its window mechanics ([#297](https://github.com/scolladon/tsgit/issues/297))
* **fetch-pack:** index received packs in two bounded-memory passes ([#293](https://github.com/scolladon/tsgit/issues/293))
* **pack:** select and emit offset deltas from gc, pack-objects and bundle-create ([#292](https://github.com/scolladon/tsgit/issues/292))
* **tree:** compare entry-name bytes on every tree read path ([#291](https://github.com/scolladon/tsgit/issues/291))

### Features

* **fetch-pack:** index received packs in two bounded-memory passes ([#293](https://github.com/scolladon/tsgit/issues/293)) ([1c6c5e5](https://github.com/scolladon/tsgit/commit/1c6c5e5d80ae7f126aafa2e851916ba99358e4c3))
* **pack:** order delta candidates by git's name hash and match its window mechanics ([#297](https://github.com/scolladon/tsgit/issues/297)) ([1f84254](https://github.com/scolladon/tsgit/commit/1f84254cc511b77e29d96dfaa8d8f7beb0761d4e))
* **pack:** select and emit offset deltas from gc, pack-objects and bundle-create ([#292](https://github.com/scolladon/tsgit/issues/292)) ([5d2e435](https://github.com/scolladon/tsgit/commit/5d2e435fcc83c0850a5ddc798ab9eea0d6a1dac2))
* **tree:** compare entry-name bytes on every tree read path ([#291](https://github.com/scolladon/tsgit/issues/291)) ([5ac0cf0](https://github.com/scolladon/tsgit/commit/5ac0cf0a823ecd6a6a802703d3e9c6586b5de0aa))


### Bug Fixes

* **adapters:** handle broken-pipe errors when writing command stdin ([#288](https://github.com/scolladon/tsgit/issues/288)) ([f83c342](https://github.com/scolladon/tsgit/commit/f83c342116f56906016c2b0ca15a8fdf2586a66c))
* **adapters:** refuse occupied names on every write surface and enforce POSIX rename kinds on Windows ([#296](https://github.com/scolladon/tsgit/issues/296)) ([7af43d5](https://github.com/scolladon/tsgit/commit/7af43d5c0e0b981bb1dcc16404cb8872cef8e221))
* **bench:** keep shared fixtures pristine and except workers-types from check:deps ([#294](https://github.com/scolladon/tsgit/issues/294)) ([18dff9c](https://github.com/scolladon/tsgit/commit/18dff9cabe060779937ff18c24ed2f18b800d487))
* publish the benchmark snapshot again and receive already-present packs as git does ([#295](https://github.com/scolladon/tsgit/issues/295)) ([dedd61b](https://github.com/scolladon/tsgit/commit/dedd61b6cedf6ae9c9f36fd72f559ed597b5fc81))
* **reflog:** read reflogs leniently and rewrite them byte-faithfully, matching git ([#290](https://github.com/scolladon/tsgit/issues/290)) ([aa4d273](https://github.com/scolladon/tsgit/commit/aa4d273e187dae2b8605a8e0b117a8fdf1f1a2cf))


### Performance

* remediate the 2026-08 performance review — reads, walks, checkout, caches, concurrency, gc ([#285](https://github.com/scolladon/tsgit/issues/285)) ([cc80014](https://github.com/scolladon/tsgit/commit/cc80014e94243893d44561b1f207a820cc0231ef))

## [3.6.0](https://github.com/scolladon/tsgit/compare/v3.5.0...v3.6.0) (2026-08-24)


### Features

* accept an explicit commonDir on openRepository across every runtime ([#283](https://github.com/scolladon/tsgit/issues/283)) ([acfe17e](https://github.com/scolladon/tsgit/commit/acfe17e3117b530c3a0063737c75e73ca25e7f92))

## [3.5.0](https://github.com/scolladon/tsgit/compare/v3.4.0...v3.5.0) (2026-08-23)


### Features

* bare repositories, explicit layout arguments, and faithful work-tree refusals ([#277](https://github.com/scolladon/tsgit/issues/277)) ([d3a3af4](https://github.com/scolladon/tsgit/commit/d3a3af485dc7af28211e1c92748c9f6c4082e756))
* reftable ref storage as a complete backend — read, write and compaction ([#281](https://github.com/scolladon/tsgit/issues/281)) ([6fb2e64](https://github.com/scolladon/tsgit/commit/6fb2e643c20f3abd51a79bd515ca28182d539a9a))
* refuse repositories git refuses — repository-format and ownership-trust acceptance gates ([#279](https://github.com/scolladon/tsgit/issues/279)) ([3da7be1](https://github.com/scolladon/tsgit/commit/3da7be188bbcc1532bbe75b8d2da264f54ad4128))
* SHA-256 object format at full write parity, plus bundle v3 ([#280](https://github.com/scolladon/tsgit/issues/280)) ([ed7ca3d](https://github.com/scolladon/tsgit/commit/ed7ca3dfbde6a463518c7c73355ac77fe6a7021b))

## [3.4.0](https://github.com/scolladon/tsgit/compare/v3.3.0...v3.4.0) (2026-08-16)


### Features

* make the object-store gate the multi-pack-index load alone ([#274](https://github.com/scolladon/tsgit/issues/274)) ([a4a1663](https://github.com/scolladon/tsgit/commit/a4a166385f6b78c17be31ef6df14bc913f1c9cc6))
* relax path containment to git's security model and recover the containment tax ([#273](https://github.com/scolladon/tsgit/issues/273)) ([a4c924a](https://github.com/scolladon/tsgit/commit/a4c924a7db3ffceae561ee475e49adc1421cc9bd))
* write the pack reverse index beside every pack index as git does ([#271](https://github.com/scolladon/tsgit/issues/271)) ([5ecb26e](https://github.com/scolladon/tsgit/commit/5ecb26ebf86983e126282a7b69c7e2c97222ed5e))


### Bug Fixes

* make the tree-depth caps bound what they claim, and track Node release lines by alias ([#275](https://github.com/scolladon/tsgit/issues/275)) ([46c6bd1](https://github.com/scolladon/tsgit/commit/46c6bd1c7d8791143f281260548dc2c232807ee6))


### Performance

* remediate the 2026-08-16 performance review ([#276](https://github.com/scolladon/tsgit/issues/276)) ([3f5b9ba](https://github.com/scolladon/tsgit/commit/3f5b9ba6a665056aa04387fb227932e3afb1af91))

## [3.3.0](https://github.com/scolladon/tsgit/compare/v3.2.1...v3.3.0) (2026-08-11)


### Features

* read the multi-pack-index as git does ([#268](https://github.com/scolladon/tsgit/issues/268)) ([988f34b](https://github.com/scolladon/tsgit/commit/988f34b14fe398a06527ea71cf262b792749b0b2))
* read the pack reverse index and bitmaps as git does ([#270](https://github.com/scolladon/tsgit/issues/270)) ([878c417](https://github.com/scolladon/tsgit/commit/878c4173867dc717a61402bc86f228ce1b0e4895))


### Bug Fixes

* accept pack version 3 and degrade unusable packs per-pack like git ([#265](https://github.com/scolladon/tsgit/issues/265)) ([e6e1d7e](https://github.com/scolladon/tsgit/commit/e6e1d7e577324359f4c25806bb2ba4daf0b4c0db))
* report inaccessible packs and unreadable objects from fsck like git ([#267](https://github.com/scolladon/tsgit/issues/267)) ([7bf4469](https://github.com/scolladon/tsgit/commit/7bf44695d9028a84b4135f698d4b46d37e4886ec))

## [3.2.1](https://github.com/scolladon/tsgit/compare/v3.2.0...v3.2.1) (2026-08-01)


### Bug Fixes

* single-flight the pack registry so no FileHandle is orphaned to the garbage collector ([#263](https://github.com/scolladon/tsgit/issues/263)) ([8229724](https://github.com/scolladon/tsgit/commit/8229724cf4f66f3164b0620aae68418e247cdf59))

## [3.2.0](https://github.com/scolladon/tsgit/compare/v3.1.2...v3.2.0) (2026-07-31)


### Features

* ship a single-file no-build browser bundle ([#257](https://github.com/scolladon/tsgit/issues/257)) ([70ae1ee](https://github.com/scolladon/tsgit/commit/70ae1ee5e5b5911d6ef818ad2e599ef2ef83e0b6))


### Bug Fixes

* mask shallow-boundary parents so commit walks stop at the cut ([#260](https://github.com/scolladon/tsgit/issues/260)) ([09224d4](https://github.com/scolladon/tsgit/commit/09224d4925e6ae53d85c09c8235c051fdc30c561))
* open repositories through .git gitfile pointers (linked worktrees, submodules, separate git dirs) ([#259](https://github.com/scolladon/tsgit/issues/259)) ([3e90991](https://github.com/scolladon/tsgit/commit/3e909914d76e8387aaaad31824e9606677ee6308))


### Performance

* compare small whitespace-mode blob pairs without streaming ([#261](https://github.com/scolladon/tsgit/issues/261)) ([6107c65](https://github.com/scolladon/tsgit/commit/6107c65e9e5532934d5be60907537304de01929b))

## [3.1.2](https://github.com/scolladon/tsgit/compare/v3.1.1...v3.1.2) (2026-07-28)


### Performance

* walk the recursive tree diff and flatten over raw byte cursors ([#255](https://github.com/scolladon/tsgit/issues/255)) ([b936120](https://github.com/scolladon/tsgit/commit/b9361205db4ce7c08565fc193e2e0c640e657a1d))

## [3.1.1](https://github.com/scolladon/tsgit/compare/v3.1.0...v3.1.1) (2026-07-27)


### Performance

* close the isomorphic-git gap and land the sfdx-git-delta spike findings ([#253](https://github.com/scolladon/tsgit/issues/253)) ([5b02139](https://github.com/scolladon/tsgit/commit/5b0213977dfac101fe88dd7d39588ce3a015d57a))

## [3.1.0](https://github.com/scolladon/tsgit/compare/v3.0.0...v3.1.0) (2026-07-26)


### Features

* git-faithful branch/remote and push.default resolution ([#215](https://github.com/scolladon/tsgit/issues/215)) ([f73f9a1](https://github.com/scolladon/tsgit/commit/f73f9a100a93d0a00a285b9ebc5899e175db3f3e))
* GPG signing — signed commits, tags, and pushes ([#209](https://github.com/scolladon/tsgit/issues/209)) ([164b2e6](https://github.com/scolladon/tsgit/commit/164b2e620ced7ce978b4945b8d847951ee1b8efa))
* smart-HTTP protocol v2 for fetch and clone, with corrected v1 fallback ([#210](https://github.com/scolladon/tsgit/issues/210)) ([0bb9e88](https://github.com/scolladon/tsgit/commit/0bb9e8835ac9e3b58ea442755d65e9c67d2cb8a5))
* SSH transport for clone, fetch, pull, and push ([#207](https://github.com/scolladon/tsgit/issues/207)) ([857039b](https://github.com/scolladon/tsgit/commit/857039b7153f1434229ad9f9f48ccacdc59ce013))
* zero-dependency inflate decoder for browser/memory large-entry pack clone ([#216](https://github.com/scolladon/tsgit/issues/216)) ([7a1dd5d](https://github.com/scolladon/tsgit/commit/7a1dd5d493a3607ef3778a116a93d607aa618156))


### Bug Fixes

* **merge:** user-configured driver overrides the same-named built-in ([#243](https://github.com/scolladon/tsgit/issues/243)) ([01174e1](https://github.com/scolladon/tsgit/commit/01174e170a5ec38316b5e05ab89733fcbfc59135))
* **mutation:** disable vitest bail and correct the phantom-survivor record ([#250](https://github.com/scolladon/tsgit/issues/250)) ([f963f2a](https://github.com/scolladon/tsgit/commit/f963f2a5bdea7ececdd059707f01d00d1c1be657))
* **repository:** drive-letter and UNC aware commonAncestor for worktree fs ([#242](https://github.com/scolladon/tsgit/issues/242)) ([e1d5208](https://github.com/scolladon/tsgit/commit/e1d52083d49fd5cbef32fbcde530ddb027535ef7))


### Performance

* **blame:** TREESAME skip + O(path-depth) tree descent ([#229](https://github.com/scolladon/tsgit/issues/229)) ([50d3a08](https://github.com/scolladon/tsgit/commit/50d3a08827a712c7ce28d81190c0fe3590d4c1c2))
* describe early-termination traversal breaks ([#219](https://github.com/scolladon/tsgit/issues/219)) ([7320050](https://github.com/scolladon/tsgit/commit/732005096439b36ae3449776feb5c92a6f053d05))
* migrate the commit priority-queue to an O(N log N) binary heap ([#221](https://github.com/scolladon/tsgit/issues/221)) ([4383078](https://github.com/scolladon/tsgit/commit/43830781172b67c7d236d9fd75dc14a9dd894a3e))
* **node-fs:** amortise the status:clean containment tax ([#231](https://github.com/scolladon/tsgit/issues/231)) ([35ea4ec](https://github.com/scolladon/tsgit/commit/35ea4eca331a1956390fceec8d6f4ddabb6c7c1a))
* optimise the node fs containment hot path (await-gate, closure hoist, lstat parent cache) ([#225](https://github.com/scolladon/tsgit/issues/225)) ([5820c78](https://github.com/scolladon/tsgit/commit/5820c789438f667a648e842e9f299e2e9af4046b))
* prune name-rev walk at the target date cutoff ([#220](https://github.com/scolladon/tsgit/issues/220)) ([5af3f45](https://github.com/scolladon/tsgit/commit/5af3f455c2821e235149a749ffe6cd866e9e7316))
* stop shipping source maps to shrink the npm tarball ~2× ([#222](https://github.com/scolladon/tsgit/issues/222)) ([fc0105f](https://github.com/scolladon/tsgit/commit/fc0105ff0bed1343f5ae7104ceb967763636bf35))


### Documentation

* audit the e2e test tier and confirm it is already minimal ([#246](https://github.com/scolladon/tsgit/issues/246)) ([9d84ccc](https://github.com/scolladon/tsgit/commit/9d84ccc06b3942ae1c507f0038b87abc9b9717f2))
* drop stale workers-types filter note from manifest ([#218](https://github.com/scolladon/tsgit/issues/218)) ([b10ac0f](https://github.com/scolladon/tsgit/commit/b10ac0f725297e6158f6e17450b2a2e446f24270))
* publish honest competitor benchmark comparison vs isomorphic-git ([#230](https://github.com/scolladon/tsgit/issues/230)) ([f5829c9](https://github.com/scolladon/tsgit/commit/f5829c96d90bf2cb2d5bddbeb2b6fce1c5935d50))
* reorder Phase 26 backlog into execution sequence ([1656f98](https://github.com/scolladon/tsgit/commit/1656f98fd742d7dba2cc365ef4563f5695d9ae15))
* root-cause the stryker vitest-4 phantom survivors and harden mutation triage ([#249](https://github.com/scolladon/tsgit/issues/249)) ([61d0ed7](https://github.com/scolladon/tsgit/commit/61d0ed721b89149c5265aaaab6eb3bf3977b6523))
* spike streaming streamInflate output cap ([#217](https://github.com/scolladon/tsgit/issues/217)) ([c83b932](https://github.com/scolladon/tsgit/commit/c83b9326ebd3fdfb2637bee62b34375a725f82d1))


### Refactor

* centralize magic literals into named constants ([#211](https://github.com/scolladon/tsgit/issues/211)) ([69dabf5](https://github.com/scolladon/tsgit/commit/69dabf51cc2396c9d815b021fb82705c7b168871))

## [3.0.0](https://github.com/scolladon/tsgit/compare/v2.0.1...v3.0.0) (2026-07-02)


### ⚠ BREAKING CHANGES

* **status:** correlate staged/unstaged per path with diff endpoints ([#140](https://github.com/scolladon/tsgit/issues/140))
* standardise the commit-ish parameter on `rev` (rev/from-to/ref vocabulary) ([#137](https://github.com/scolladon/tsgit/issues/137))
* **merge:** run/continue/abort namespace, fastForward enum, internal reflog channel ([#136](https://github.com/scolladon/tsgit/issues/136))
* **snapshot:** stop leaking snapshot wiring from the public barrel ([#133](https://github.com/scolladon/tsgit/issues/133))
* **status:** type-changed/mode-changed kinds + unmerged paths ([#128](https://github.com/scolladon/tsgit/issues/128))
* **status:** real index-vs-HEAD staged column (Changes to be committed) ([#127](https://github.com/scolladon/tsgit/issues/127))
* **show,diff:** structured output only — drop cosmetic rendering surface ([#126](https://github.com/scolladon/tsgit/issues/126))

### Features

* active-driver filter, clean/smudge, and textconv support ([#195](https://github.com/scolladon/tsgit/issues/195)) ([bbbce35](https://github.com/scolladon/tsgit/commit/bbbce35d9376ca8664fdd04f15c3e9f7ad081533))
* archive — byte-faithful tar + zip export ([#199](https://github.com/scolladon/tsgit/issues/199)) ([63009dd](https://github.com/scolladon/tsgit/commit/63009dd9476f4b7865abcfe2e348dbe3680907d1))
* bisect — pure midpoint primitive returning structured halving data ([#202](https://github.com/scolladon/tsgit/issues/202)) ([f0e92ec](https://github.com/scolladon/tsgit/commit/f0e92ec62a14cb0620cd1768c3eaa9edd7acd64b))
* **blame:** line-by-line authorship via reverse-diff history walk ([#130](https://github.com/scolladon/tsgit/issues/130)) ([5e542d6](https://github.com/scolladon/tsgit/commit/5e542d68c4e142260c54a98faec09b3e33b871b5))
* bundle — create / verify / list-heads ([#201](https://github.com/scolladon/tsgit/issues/201)) ([ed03755](https://github.com/scolladon/tsgit/commit/ed03755f302e137ceb8df3551d1b60df1fe0429a))
* **config:** cache config tokens, eager merge-driver refusal, empty path-like feature-off ([#181](https://github.com/scolladon/tsgit/issues/181)) ([f1eb1e7](https://github.com/scolladon/tsgit/commit/f1eb1e72bec65bf5919bb119d767c37700d0b19a))
* **config:** char-wise config parser parity ([#172](https://github.com/scolladon/tsgit/issues/172)) ([7292a50](https://github.com/scolladon/tsgit/commit/7292a50aef8958f1bac86eae2f51a1d534f29f9a))
* **config:** exact subsection identity and raw section-name addressing ([#168](https://github.com/scolladon/tsgit/issues/168)) ([c67bcc2](https://github.com/scolladon/tsgit/commit/c67bcc244af8efd7dabc667410c6f91d90525822))
* **config:** faithful int-typed core compression config validation ([#182](https://github.com/scolladon/tsgit/issues/182)) ([65bf21b](https://github.com/scolladon/tsgit/commit/65bf21b8d18ec1061d65da962ce4efba7f5c22b4))
* **config:** git-faithful quoted-value (un)escaping in the config reader and writer ([#162](https://github.com/scolladon/tsgit/issues/162)) ([3356c5f](https://github.com/scolladon/tsgit/commit/3356c5f13c29822b48201ea5235d148c86f0a9b5))
* **config:** refuse valueless string config across the remaining keys ([#179](https://github.com/scolladon/tsgit/issues/179)) ([da4dba3](https://github.com/scolladon/tsgit/commit/da4dba39ad43c4e0d048df756b5df14419c32660))
* **config:** refuse valueless string config with git's missing-value message ([#170](https://github.com/scolladon/tsgit/issues/170)) ([ef10ea8](https://github.com/scolladon/tsgit/commit/ef10ea8baa1c4cb46a43ec631e07fffd80b19699))
* **config:** span-aware line surgery for multi-line entries ([#166](https://github.com/scolladon/tsgit/issues/166)) ([586affe](https://github.com/scolladon/tsgit/commit/586affeea5c1171fe7b4eb17dccc58966fb2c215))
* **config:** subsection-name (un)escaping in section headers ([#164](https://github.com/scolladon/tsgit/issues/164)) ([3a5605c](https://github.com/scolladon/tsgit/commit/3a5605c17f403bafef52c8d46ecb63844bf55a59))
* **config:** valueless keys parse as git NULL entries ([#165](https://github.com/scolladon/tsgit/issues/165)) ([0452ce7](https://github.com/scolladon/tsgit/commit/0452ce79e2223867250ecde41ed69fea7601387d))
* conflict-marker size + per-operation conflict labels ([#161](https://github.com/scolladon/tsgit/issues/161)) ([1c96a0c](https://github.com/scolladon/tsgit/commit/1c96a0c7a77ea1b1c2b04d1b1306c038c7100af4))
* converge log/diff onto the read model (log defaults to git date order) ([#142](https://github.com/scolladon/tsgit/issues/142)) ([9e8f183](https://github.com/scolladon/tsgit/commit/9e8f1833c487aada2354564a50039b18d918eb65))
* custom merge drivers (.gitattributes merge=&lt;driver&gt;) ([#159](https://github.com/scolladon/tsgit/issues/159)) ([eac30e5](https://github.com/scolladon/tsgit/commit/eac30e58100ca3da901615557e48e3ab898b7498))
* **describe:** byte-faithful candidate selection (git early-termination) ([#145](https://github.com/scolladon/tsgit/issues/145)) ([a86d101](https://github.com/scolladon/tsgit/commit/a86d101d3d88bc0e74789439b28c9690f40f9f3f))
* **describe:** nearest-tag distance (git describe), structured-output only ([#123](https://github.com/scolladon/tsgit/issues/123)) ([bb22dcb](https://github.com/scolladon/tsgit/commit/bb22dcbc166daedca76912467aa210eaf236ace9))
* **diff:** faithful gitlink/submodule diffs across all change kinds ([#194](https://github.com/scolladon/tsgit/issues/194)) ([adb03cf](https://github.com/scolladon/tsgit/commit/adb03cf74fc0282121471dcd5445ee83a3d5d319))
* **diff:** honour diff/binary attribute in binary-vs-text decision ([#196](https://github.com/scolladon/tsgit/issues/196)) ([bfe55b0](https://github.com/scolladon/tsgit/commit/bfe55b098b4cb24c8ac02e232d2b25fb42b78171))
* **diff:** recursive tree-diff for the shared patch path ([#121](https://github.com/scolladon/tsgit/issues/121)) ([4492407](https://github.com/scolladon/tsgit/commit/4492407b9a8343cafc5b0fd5a3ecf84edda9b319))
* **diff:** similarity rename, copy, and break detection (-M/-C/-B) ([#188](https://github.com/scolladon/tsgit/issues/188)) ([1651a29](https://github.com/scolladon/tsgit/commit/1651a29ab17beb90c985da4e96d2aed73f9a00ac))
* **diff:** whitespace diff options (-w / -b / --ignore-space-at-eol / --ignore-cr-at-eol / --ignore-blank-lines) ([#189](https://github.com/scolladon/tsgit/issues/189)) ([adf4c7f](https://github.com/scolladon/tsgit/commit/adf4c7f130903ebd3e513dabc20744198ba588b6))
* fsck — repository integrity check ([#197](https://github.com/scolladon/tsgit/issues/197)) ([ac88e66](https://github.com/scolladon/tsgit/commit/ac88e661e0ce90a590439f4b42c9c717bc78668e))
* **grep:** grep command with JavaScript RegExp pattern grammar ([#192](https://github.com/scolladon/tsgit/issues/192)) ([f4b2a02](https://github.com/scolladon/tsgit/commit/f4b2a026cba7b6dda6dff161c0db08d5c5b00b16))
* **hooks:** hook coverage parity — prepare-commit-msg, post-commit, post-merge, post-checkout, pre-rebase, post-rewrite ([#158](https://github.com/scolladon/tsgit/issues/158)) ([e9a15c7](https://github.com/scolladon/tsgit/commit/e9a15c7d8481a97639591e9dceec0a7f7de4e586))
* log parent-count filter, faithful type-change patch, and diff faithfulness pins ([#193](https://github.com/scolladon/tsgit/issues/193)) ([9dc544f](https://github.com/scolladon/tsgit/commit/9dc544fb040c5fc30c95c9f1a4fba426fce493a3))
* **merge:** add/add content merge + distinct-types rename ([#163](https://github.com/scolladon/tsgit/issues/163)) ([b59717f](https://github.com/scolladon/tsgit/commit/b59717f6fb6b9f360728236c105aea3e41f67efd))
* **merge:** distinct types with a base — per-side renames, symlink pairs, mode-aware conflict writes ([#167](https://github.com/scolladon/tsgit/issues/167)) ([bb7b607](https://github.com/scolladon/tsgit/commit/bb7b607e377aded96b63b6e38be9c4bd62095520))
* **merge:** materialise non-conflict outcomes to the working tree + index ([#156](https://github.com/scolladon/tsgit/issues/156)) ([d346826](https://github.com/scolladon/tsgit/commit/d346826a3c11535a5915627d30613870a69961d0))
* **merge:** union built-in merge driver via per-region content merge ([#160](https://github.com/scolladon/tsgit/issues/160)) ([c886c7a](https://github.com/scolladon/tsgit/commit/c886c7abe43dbdfb6d6d3646787fe249d72317bc))
* **name-rev:** name a commit by the nearest containing ref (+ describe --contains) ([#150](https://github.com/scolladon/tsgit/issues/150)) ([7b8a65c](https://github.com/scolladon/tsgit/commit/7b8a65cdd351aca40c0f75081bb55e6f2c9cf6dd))
* notes — git-faithful add/read/list/remove on refs/notes/* ([#204](https://github.com/scolladon/tsgit/issues/204)) ([325a53b](https://github.com/scolladon/tsgit/commit/325a53b41e328f5f406275ee576eaaf439801d23))
* **primitives:** streamBlob with streaming working-tree writes ([#191](https://github.com/scolladon/tsgit/issues/191)) ([c661f52](https://github.com/scolladon/tsgit/commit/c661f52d28d6d628520acc3ec2ebda09d4e5e37a))
* **range-diff:** compare two commit ranges (structured range-diff) ([#148](https://github.com/scolladon/tsgit/issues/148)) ([11605d1](https://github.com/scolladon/tsgit/commit/11605d1f2c557e03109c6ad9f8e0e2afea6e9b5d))
* **read-model:** readFileAt(rev, path) ([#135](https://github.com/scolladon/tsgit/issues/135)) ([6334215](https://github.com/scolladon/tsgit/commit/63342156095a85e2543d835edfbdbef716905c61))
* **read-model:** walkCommitsByDate + foldSubject (23.4b) ([#134](https://github.com/scolladon/tsgit/issues/134)) ([9ebe48b](https://github.com/scolladon/tsgit/commit/9ebe48bdd024571cfee47bb18a0ae0914fc57610))
* **shortlog:** per-author commit summary ([#147](https://github.com/scolladon/tsgit/issues/147)) ([d79b75a](https://github.com/scolladon/tsgit/commit/d79b75a0c71beefe028f33518ccd08becd3083f8))
* **show,diff:** structured output only — drop cosmetic rendering surface ([#126](https://github.com/scolladon/tsgit/issues/126)) ([240cc89](https://github.com/scolladon/tsgit/commit/240cc89ee9f11a10a696eb77d3015a0b716741aa))
* **show:** formatted object output for commit/tag/tree/blob ([#118](https://github.com/scolladon/tsgit/issues/118)) ([9ca696a](https://github.com/scolladon/tsgit/commit/9ca696a63fbb51211b2b8e6d3b66774de746509b))
* **show:** v2 flags (pretty, stat, combined diff, date modes, rev:path) ([#122](https://github.com/scolladon/tsgit/issues/122)) ([a2e8722](https://github.com/scolladon/tsgit/commit/a2e8722e453a527fc49a034511e64caea8fe03dd))
* **status:** carry conflicted-path worktree mode on UnmergedEntry ([#146](https://github.com/scolladon/tsgit/issues/146)) ([6c432ad](https://github.com/scolladon/tsgit/commit/6c432ad9ee26507bfb901e85c39ab125b1b901ac))
* **status:** correlate staged/unstaged per path with diff endpoints ([#140](https://github.com/scolladon/tsgit/issues/140)) ([ace3785](https://github.com/scolladon/tsgit/commit/ace3785bebca44b171064c16613efd63968d1438))
* **status:** real index-vs-HEAD staged column (Changes to be committed) ([#127](https://github.com/scolladon/tsgit/issues/127)) ([4e9f943](https://github.com/scolladon/tsgit/commit/4e9f9433ee9f89f57d0648fe3bb883248d8b82dd))
* **status:** type-changed/mode-changed kinds + unmerged paths ([#128](https://github.com/scolladon/tsgit/issues/128)) ([33fa9f4](https://github.com/scolladon/tsgit/commit/33fa9f4fddc397f8f76f01209e8d7c9c21610fd1))
* **submodule:** network write side — add / update (+ sync --recursive) ([#155](https://github.com/scolladon/tsgit/issues/155)) ([79a9d6e](https://github.com/scolladon/tsgit/commit/79a9d6e37a407d7365babda81b3ce3454bfa850f))
* **submodule:** write side (local) — init/sync/deinit ([#153](https://github.com/scolladon/tsgit/issues/153)) ([dfd397b](https://github.com/scolladon/tsgit/commit/dfd397b133ca5aaf87da071bb1768ee80213c202))
* **types:** re-export facade-reachable public type surface from all entries ([#186](https://github.com/scolladon/tsgit/issues/186)) ([dd9f6ef](https://github.com/scolladon/tsgit/commit/dd9f6ef4b2097a0e7c8e04514bd74e6cf5bd58c0))
* **whatchanged:** log walk with raw structured changes ([#149](https://github.com/scolladon/tsgit/issues/149)) ([30466f5](https://github.com/scolladon/tsgit/commit/30466f56cb6342abf935786ffc428dd7bf9aa753))
* **worktree:** add / list / move / remove (linked working trees over one gitdir) ([#157](https://github.com/scolladon/tsgit/issues/157)) ([b3c53ef](https://github.com/scolladon/tsgit/commit/b3c53efa0298b66f425341c9acf6b36a6b2670b0))


### Bug Fixes

* **checkout:** replace an occupying symlink with a regular file via one shared writer ([#177](https://github.com/scolladon/tsgit/issues/177)) ([0daf403](https://github.com/scolladon/tsgit/commit/0daf40311f2b5c9f01608d2936e53a23f6a7a8d7))
* **merge:** refuse conflicting merges that would overwrite dirty or untracked paths ([#178](https://github.com/scolladon/tsgit/issues/178)) ([53b61b4](https://github.com/scolladon/tsgit/commit/53b61b42b0b84a57e8c50ceab7bd4b8921b93527))
* read pack objects whose compressed payload exceeds 64 KiB ([#185](https://github.com/scolladon/tsgit/issues/185)) ([0d58f72](https://github.com/scolladon/tsgit/commit/0d58f72ea785727c52a00ddb95a56114c16165d3))


### Documentation

* **backlog:** add 23.1b for deferred show v2 flags ([#120](https://github.com/scolladon/tsgit/issues/120)) ([f9a1302](https://github.com/scolladon/tsgit/commit/f9a1302040e65ea6e2e7e2aa53f91a7ef827a625))
* **backlog:** add 26.11 — date-priority-queue heap migration ([c374290](https://github.com/scolladon/tsgit/commit/c3742908172c151673da4eb0680b0dc03c4f08c7))
* **backlog:** reorder Phase 26 so refactoring precedes the perf pass ([#154](https://github.com/scolladon/tsgit/issues/154)) ([6adba12](https://github.com/scolladon/tsgit/commit/6adba128c25bd01537a6e849b3c9812b8212f71e))
* **backlog:** sub-itemize 23.4 API-foundation program; renumber inspection tail ([#132](https://github.com/scolladon/tsgit/issues/132)) ([dd50478](https://github.com/scolladon/tsgit/commit/dd50478e94494aad0a72d926a3225b5e31b5c08b))
* **backlog:** tick 23.4 umbrella ([#198](https://github.com/scolladon/tsgit/issues/198)) ([d027ca5](https://github.com/scolladon/tsgit/commit/d027ca5b3251f0fe594b2749acc1c65a29cbd9f6))
* **backlog:** track 23.2b — status staged column (describe --dirty follow-up) ([#124](https://github.com/scolladon/tsgit/issues/124)) ([6285019](https://github.com/scolladon/tsgit/commit/628501938f003856c5a26ddea00e7828dfe13c57))
* **backlog:** track 23.7 (name-rev / describe --contains); multi-arg non-goal ([#125](https://github.com/scolladon/tsgit/issues/125)) ([010cdce](https://github.com/scolladon/tsgit/commit/010cdce1483c30871f7f01f4f2bcb30becc354b4))
* **workflow:** add promote-workflow design-session brief ([aceb5aa](https://github.com/scolladon/tsgit/commit/aceb5aa41b28548e9706eb95cc63a12a503de18a))
* **workflow:** add spelling check to review fix-batch gate ([f38dd6c](https://github.com/scolladon/tsgit/commit/f38dd6c4865cf5bc4021d5af69973693de80f82f))
* **workflow:** gate PR creation on scoped mutation triage ([044a925](https://github.com/scolladon/tsgit/commit/044a9254ea60667f2dd0f37882ff6271f2547c00))
* **workflow:** model-matched delegation, parallel 4-dim reviews, non-blocking mutation ([5d9b915](https://github.com/scolladon/tsgit/commit/5d9b9150db7bfd821c5e70dbcc8e1dc4f265d468))
* **workflow:** tighten the tsgit forge declination ([#173](https://github.com/scolladon/tsgit/issues/173)) ([efd3066](https://github.com/scolladon/tsgit/commit/efd3066f7cbc5bec16c9d9ec885820fb061eb315))


### Refactor

* consolidate the date-ordered commit priority-queue ([#131](https://github.com/scolladon/tsgit/issues/131)) ([4640a2f](https://github.com/scolladon/tsgit/commit/4640a2fe23fcb635f02d88810622aa9eca902c57))
* **merge:** run/continue/abort namespace, fastForward enum, internal reflog channel ([#136](https://github.com/scolladon/tsgit/issues/136)) ([7f761e4](https://github.com/scolladon/tsgit/commit/7f761e4c49ccfd70e7218fb643852d73665e456f))
* **snapshot:** stop leaking snapshot wiring from the public barrel ([#133](https://github.com/scolladon/tsgit/issues/133)) ([914c15c](https://github.com/scolladon/tsgit/commit/914c15c96a66d6dd4b935144af5c64f0f8552d06))
* standardise the commit-ish parameter on `rev` (rev/from-to/ref vocabulary) ([#137](https://github.com/scolladon/tsgit/issues/137)) ([0339612](https://github.com/scolladon/tsgit/commit/033961228e0f545e7cdeaa30c0c9093c261dd486))
* unify all working-tree path joins into joinPath and joinPathSegment ([#184](https://github.com/scolladon/tsgit/issues/184)) ([6b25fb3](https://github.com/scolladon/tsgit/commit/6b25fb3c2335ab9daf943593e2ade8fe53630018))

## [2.0.1](https://github.com/scolladon/tsgit/compare/v2.0.0...v2.0.1) (2026-06-02)


### Documentation

* **backlog:** define 26.6 competitor benchmark comparison ([#116](https://github.com/scolladon/tsgit/issues/116)) ([706a7ea](https://github.com/scolladon/tsgit/commit/706a7eab136cfead5893a66f9b38592be4a3fd71))

## [2.0.0](https://github.com/scolladon/tsgit/compare/v1.3.0...v2.0.0) (2026-06-02)


### ⚠ BREAKING CHANGES

* **runbook:** v2.0.0 ships the merged-but-unreleased API breaks from v1.3.0..HEAD — mergeBase(commits, opts) is array-only (was bidirectional); the CRUD porcelain (remote/branch/tag/sparseCheckout) is namespace-only (the callable discriminator form is removed).

### Features

* cherry-pick (single + range) ([#99](https://github.com/scolladon/tsgit/issues/99)) ([2e01738](https://github.com/scolladon/tsgit/commit/2e01738c21549294138a015c6571412a54cccd8b))
* config porcelain on repo.* (nested namespace, all four scopes, quote-on-write) ([#87](https://github.com/scolladon/tsgit/issues/87)) ([c232f23](https://github.com/scolladon/tsgit/commit/c232f238a1b7b45c9513b09b4c11c78aa6da430b))
* CRUD-family porcelain ([#89](https://github.com/scolladon/tsgit/issues/89)) ([9a90ab4](https://github.com/scolladon/tsgit/commit/9a90ab4cb721b838a890f5a77e7c3479246c6296))
* diff patch-text output (`diff({ format: 'patch' })`) ([#84](https://github.com/scolladon/tsgit/issues/84)) ([f667840](https://github.com/scolladon/tsgit/commit/f6678401f5a103a69747c81239b1d8e42a0d1fff))
* faithful commit-message stripspace normalization ([#93](https://github.com/scolladon/tsgit/issues/93)) ([0361668](https://github.com/scolladon/tsgit/commit/03616689bbf3be151314a6e06c6bab85248aa8d0))
* git-faithfulness interop harness for write porcelain (mv/add/rm/reset) ([#95](https://github.com/scolladon/tsgit/issues/95)) ([7fb8264](https://github.com/scolladon/tsgit/commit/7fb82649a6fb68d81b8cceca4c5bc7f14dd59120))
* merge state machine — abortMerge / continueMerge ([#85](https://github.com/scolladon/tsgit/issues/85)) ([d4131f5](https://github.com/scolladon/tsgit/commit/d4131f54a374ee39ca2bf8e6f44683cb82187567))
* multi-base mergeBase (`--all`, `--octopus`) ([#88](https://github.com/scolladon/tsgit/issues/88)) ([2a54c19](https://github.com/scolladon/tsgit/commit/2a54c194d20e487299ae6cb39f4dd9d427927f3b))
* mv — atomic rename in index + working tree ([#92](https://github.com/scolladon/tsgit/issues/92)) ([17d0a0a](https://github.com/scolladon/tsgit/commit/17d0a0a2d47a63b71911f67321ff03b99d311720))
* pull — fetch + merge porcelain on repo.* ([#91](https://github.com/scolladon/tsgit/issues/91)) ([1332bd8](https://github.com/scolladon/tsgit/commit/1332bd85efd7c4fa871887b296b911cf8119ca3f))
* rebase --interactive (pick/reword/edit/squash/fixup/drop) ([#109](https://github.com/scolladon/tsgit/issues/109)) ([4f01b60](https://github.com/scolladon/tsgit/commit/4f01b60c3839129c8379754d6a5641763f00dc98))
* rebase (non-interactive) ([#108](https://github.com/scolladon/tsgit/issues/108)) ([2e17819](https://github.com/scolladon/tsgit/commit/2e17819fa268541ed3a8df9f5f9bd9c4baffb816))
* remote CRUD porcelain (`add`/`remove`/`rename`/`setUrl`/`show`) ([#86](https://github.com/scolladon/tsgit/issues/86)) ([ab51e0a](https://github.com/scolladon/tsgit/commit/ab51e0ae6e735a5ac71d80ffca00536344426a27))
* revert (single + range) ([#103](https://github.com/scolladon/tsgit/issues/103)) ([457a0eb](https://github.com/scolladon/tsgit/commit/457a0eb088ade168afacbb1a9fa6bc3ef2b4e547))
* **rm:** git-faithful safety valve + mutualized working-tree comparison ([#97](https://github.com/scolladon/tsgit/issues/97)) ([5fa805d](https://github.com/scolladon/tsgit/commit/5fa805d68a50423791ca6aca789752cf4579f84b))
* **snapshot:** snapshot+join engine ([#81](https://github.com/scolladon/tsgit/issues/81)) ([7d04c08](https://github.com/scolladon/tsgit/commit/7d04c089682535e6e529012cf6e5f39009a922d2))
* standalone primitives (hashBlob, isIgnored, index CRUD) ([#83](https://github.com/scolladon/tsgit/issues/83)) ([8576b94](https://github.com/scolladon/tsgit/commit/8576b942ce1a2c1419eaa911d6c563f36664b31c))
* stash (push/pop/list/drop/apply) ([#98](https://github.com/scolladon/tsgit/issues/98)) ([b4faece](https://github.com/scolladon/tsgit/commit/b4faecebdd0a5ceaccedcf647ca9c55e0d6d07dd))
* **tooling:** namespace-aware browser-surface audit ([#90](https://github.com/scolladon/tsgit/issues/90)) ([1dbd41e](https://github.com/scolladon/tsgit/commit/1dbd41ed8c9aa556f99cd2b0b660d4ae661dfa72))


### Bug Fixes

* **cherry-pick:** git-faithful abort reflog + close merge-no-mainline mutation gap ([#105](https://github.com/scolladon/tsgit/issues/105)) ([ff55741](https://github.com/scolladon/tsgit/commit/ff5574175ef542904173706bd492bb4482e1b1a5))
* **ref:** skip the no-op abort reflog, document git-faithfulness directive ([#106](https://github.com/scolladon/tsgit/issues/106)) ([16e4542](https://github.com/scolladon/tsgit/commit/16e4542a7c4131e36c3960345165dec12a1c9a8d))


### Documentation

* **backlog:** track cherry-pick abort-reflog + mutation follow-ups as 22.2a ([#104](https://github.com/scolladon/tsgit/issues/104)) ([d04c767](https://github.com/scolladon/tsgit/commit/d04c7677f5c0a4be43e11671ca833788e7fd341d))
* **backlog:** track custom merge drivers as 24.8 ([#101](https://github.com/scolladon/tsgit/issues/101)) ([9eadfb3](https://github.com/scolladon/tsgit/commit/9eadfb331c0b95e5205d5ff7c46419d8ff27a5b3))
* **backlog:** track magic-literal sweep as 26.5 ([#102](https://github.com/scolladon/tsgit/issues/102)) ([9719e58](https://github.com/scolladon/tsgit/commit/9719e58a3aaa8425a42945b3325a330f66675270))
* keep walkTree/walkWorkingTree public; snapshot surface is additive ([#113](https://github.com/scolladon/tsgit/issues/113)) ([2abcc10](https://github.com/scolladon/tsgit/commit/2abcc108939363f942cbd9157c2b4f14bcf23fcd))
* **runbook:** document release-cut footer handling ([0e6af67](https://github.com/scolladon/tsgit/commit/0e6af67f0162b97589deb496c8aa13272e318d88))
* use TypeScript LSP tool instead of Serena in workflow ([a7e54c4](https://github.com/scolladon/tsgit/commit/a7e54c4e9dc61e5be73417ad7dda10e62a1fbe82))
* **workflow:** architecture-refactor phase + --delete-branch merge ([#100](https://github.com/scolladon/tsgit/issues/100)) ([c7880df](https://github.com/scolladon/tsgit/commit/c7880dfbd2fffc6b4f982f62348ad48f3732a8b8))


### Refactor

* **commit-message:** unify the first-line projection into subjectLine ([#111](https://github.com/scolladon/tsgit/issues/111)) ([436d434](https://github.com/scolladon/tsgit/commit/436d43468976f34cd680fd293ddefc98dedc590c))
* **history-rewrite:** centralise commit-read + symbolic-HEAD helpers ([#110](https://github.com/scolladon/tsgit/issues/110)) ([2b42211](https://github.com/scolladon/tsgit/commit/2b42211a469aeec8802622eb8987f825e6687327))

## [1.3.0](https://github.com/scolladon/tsgit/compare/v1.2.0...v1.3.0) (2026-05-25)


### Features

* empty-AAA-section gate + sweep ([#71](https://github.com/scolladon/tsgit/issues/71)) ([62dc683](https://github.com/scolladon/tsgit/commit/62dc683712b066948c106b6dfe3e5ca921ff6e45))
* **harness:** E2E parity (Node x Browser x Memory) ([#76](https://github.com/scolladon/tsgit/issues/76)) ([75a0cde](https://github.com/scolladon/tsgit/commit/75a0cde6fada0cbe5eb6874f8821bba473580fb0))
* **harness:** GWT describe/it split + cancel-on-merge CI ([#72](https://github.com/scolladon/tsgit/issues/72)) ([0d97d5c](https://github.com/scolladon/tsgit/commit/0d97d5c1d5b6a4f7584fd6ad330545934fa6ffcc))
* **harness:** integration-test usefulness audit ([#75](https://github.com/scolladon/tsgit/issues/75)) ([91dfcc6](https://github.com/scolladon/tsgit/commit/91dfcc674ca8fd0bb818b6b9869b1700cf7919b4))
* **harness:** interop suite harness + GIT_* env isolation ([#79](https://github.com/scolladon/tsgit/issues/79)) ([4911c0d](https://github.com/scolladon/tsgit/commit/4911c0df5c6e8312e9bcb96d0816578cab7974f1))
* **harness:** Playwright surface coverage audit ([#77](https://github.com/scolladon/tsgit/issues/77)) ([288caf5](https://github.com/scolladon/tsgit/commit/288caf5203cbe3958c8506f5ce1d7ba38c68343a))
* **harness:** property-based tests for parsers ([#78](https://github.com/scolladon/tsgit/issues/78)) ([69fb435](https://github.com/scolladon/tsgit/commit/69fb4351ae8be2166b13781d5a10382611e054a8))
* **harness:** runtime parity matrix (Deno + Bun + Cloudflare Workers) ([#80](https://github.com/scolladon/tsgit/issues/80)) ([a0470f7](https://github.com/scolladon/tsgit/commit/a0470f702de0cddd731bde08e628b50f0098871b))
* **harness:** scanner support for skipIf/runIf two-stage call shapes ([#74](https://github.com/scolladon/tsgit/issues/74)) ([9b109c1](https://github.com/scolladon/tsgit/commit/9b109c1fecccf317fc4b017127fe6bedf849b26c))
* **harness:** unit-test expressiveness lint ([#70](https://github.com/scolladon/tsgit/issues/70)) ([4db24d2](https://github.com/scolladon/tsgit/commit/4db24d241d8025ef0c5d149b809565903e92e138))
* **mutation:** mutation pyramid ([#67](https://github.com/scolladon/tsgit/issues/67)) ([b511d7f](https://github.com/scolladon/tsgit/commit/b511d7f482753b4595bd7010f7188a401b0179b6))
* **scripts:** testing-pyramid audit ([#69](https://github.com/scolladon/tsgit/issues/69)) ([36975ef](https://github.com/scolladon/tsgit/commit/36975ef0687e2240cf6357cc8564285dcdb93804))

## [1.2.0](https://github.com/scolladon/tsgit/compare/v1.1.0...v1.2.0) (2026-05-23)


### Features

* cat-file --batch equivalent ([#63](https://github.com/scolladon/tsgit/issues/63)) ([272c00d](https://github.com/scolladon/tsgit/commit/272c00daa77fc0cc1bfde4a0d71c2c8104c98e37))
* git hooks — pre-commit, commit-msg, pre-push ([#57](https://github.com/scolladon/tsgit/issues/57)) ([c85927a](https://github.com/scolladon/tsgit/commit/c85927affc72730784b3bd1b60ed521ec1a7a90a))
* partial clone — --filter + lazy-fetch on read ([#61](https://github.com/scolladon/tsgit/issues/61)) ([2ad72af](https://github.com/scolladon/tsgit/commit/2ad72aff9f22f4732aa04006bdc990db38e3a0d4))
* reflog — .git/logs writers, @{N}/@{date} revparse, and the reflog command ([#54](https://github.com/scolladon/tsgit/issues/54)) ([b3cea6d](https://github.com/scolladon/tsgit/commit/b3cea6dfd73642464be4e0d007e3fc9c28c6c1b7))
* sparse checkout (Phase 17.3) ([#58](https://github.com/scolladon/tsgit/issues/58)) ([38f345e](https://github.com/scolladon/tsgit/commit/38f345eeb1d72ffff61db5c816f27955b00af8f1))
* sparse-checkout awareness in reset / merge (17.3a) ([#59](https://github.com/scolladon/tsgit/issues/59)) ([066ba21](https://github.com/scolladon/tsgit/commit/066ba21718d15bafc8bdc81289fe1418ffffb14d))
* submodule walk (17.5) ([#62](https://github.com/scolladon/tsgit/issues/62)) ([cfacf2b](https://github.com/scolladon/tsgit/commit/cfacf2b154c8e4b945ac86b48ec5bd4532ebe8c5))


### Bug Fixes

* harden compileGlob against ReDoS (17.3b) ([#60](https://github.com/scolladon/tsgit/issues/60)) ([aef8dc2](https://github.com/scolladon/tsgit/commit/aef8dc253528a7513ca6ec9da7bbb55fff48f07b))


### Documentation

* **adr:** 091 abandon isomorphic-git compatibility shim ([#64](https://github.com/scolladon/tsgit/issues/64)) ([6160086](https://github.com/scolladon/tsgit/commit/6160086c89ee215b875d7a4f3780d28e87af2787))
* audience-first doc restructure ([#65](https://github.com/scolladon/tsgit/issues/65)) ([5cb6a6b](https://github.com/scolladon/tsgit/commit/5cb6a6ba9e98cae2fcd7a6d8e65626a5abe9b4a9))
* **backlog:** add documentation-polish task (18.2) ([#56](https://github.com/scolladon/tsgit/issues/56)) ([acb9c62](https://github.com/scolladon/tsgit/commit/acb9c62410770df1ad21f17a99e062338322a22d))

## [1.1.0](https://github.com/scolladon/tsgit/compare/v1.0.0...v1.1.0) (2026-05-21)


### Features

* **add:** bulk-mode add --all walks the working tree (§14.1) ([#39](https://github.com/scolladon/tsgit/issues/39)) ([8cd131f](https://github.com/scolladon/tsgit/commit/8cd131f1206e8533dbb63eedc8f78a20d9a60838))
* **bench:** clone:small-repo scenario vs isomorphic-git (Phase 12.4) ([#29](https://github.com/scolladon/tsgit/issues/29)) ([7e41388](https://github.com/scolladon/tsgit/commit/7e413881902fd6346edf2eec96109c1f136799dc))
* **checkout:** materialize working tree + index on switch & path-restore (Phase 13.1) ([#30](https://github.com/scolladon/tsgit/issues/30)) ([62336f3](https://github.com/scolladon/tsgit/commit/62336f3b89c7f2bc1d54876ce9c4ffe53b7022e2))
* **checkout:** path-restore source: 'index' uses staged content ([#34](https://github.com/scolladon/tsgit/issues/34)) ([2af0f1e](https://github.com/scolladon/tsgit/commit/2af0f1ecfe511a9d91e0129edfe683039b9da2c1))
* clone smart-HTTP pack fetch ([#26](https://github.com/scolladon/tsgit/issues/26)) ([22f0594](https://github.com/scolladon/tsgit/commit/22f0594a8c62fa19e53d9e2be0993985fc50d7d7))
* **fetch:** real upload-pack-driven fetch + shallow + prune ([#27](https://github.com/scolladon/tsgit/issues/27)) ([d7ecbac](https://github.com/scolladon/tsgit/commit/d7ecbac4302b2e3911e67b378c8acf0b53644b83))
* **gitignore:** real .gitignore evaluation + status untracked (§14.3) ([#41](https://github.com/scolladon/tsgit/issues/41)) ([49a147e](https://github.com/scolladon/tsgit/commit/49a147e01f56fd0231f21f20f4f4c0817c7d9b10))
* **merge:** clean-merge three-way tree walk ([#36](https://github.com/scolladon/tsgit/issues/36)) ([af6de38](https://github.com/scolladon/tsgit/commit/af6de38608353eb7d12ad4b83d137940fa9f5c56))
* **merge:** persist conflict state for three-way merges ([#38](https://github.com/scolladon/tsgit/issues/38)) ([5ecd61a](https://github.com/scolladon/tsgit/commit/5ecd61a99e087de5c16669944486c28eb9e87cf9))
* **pathspec:** globs across add/rm/checkout ([#42](https://github.com/scolladon/tsgit/issues/42)) ([963a72b](https://github.com/scolladon/tsgit/commit/963a72b9d86dfc622e6905a5ffa30066a7d6153a))
* **push:** receive-pack negotiation + pack send + force-with-lease (Phase 12.3) ([#28](https://github.com/scolladon/tsgit/issues/28)) ([a191a35](https://github.com/scolladon/tsgit/commit/a191a353129d43ab8400c6cd240c16a61183e28a))
* **read-object:** bounded-size reads + parallel-capped merge blob fetch ([#37](https://github.com/scolladon/tsgit/issues/37)) ([3ca03a7](https://github.com/scolladon/tsgit/commit/3ca03a7a1820ee89b2b3e4bc3e902fb2c098b4e8))
* **reset:** hard mode materialises index and working tree ([#32](https://github.com/scolladon/tsgit/issues/32)) ([b620a0a](https://github.com/scolladon/tsgit/commit/b620a0a522134196e0110aafad0e02110ae8e523))
* **reset:** mixed mode rebuilds index from target tree (Phase 13.2) ([#31](https://github.com/scolladon/tsgit/issues/31)) ([f0039d3](https://github.com/scolladon/tsgit/commit/f0039d3e3e2ad620884fffe63456097fff995032))
* **windows:** full windows support ([e9e82e6](https://github.com/scolladon/tsgit/commit/e9e82e61a2d5c9dcbb4c16b2ae3db1a0e52d9ba8))


### Bug Fixes

* **checkout:** acquire index lock before readIndex — close TOCTOU (Phase 13.5) ([#33](https://github.com/scolladon/tsgit/issues/33)) ([26889c0](https://github.com/scolladon/tsgit/commit/26889c00eb8a27d2f9c4122959108344fba62f24))
* **index-parser:** reject unsafe paths at parse time ([#35](https://github.com/scolladon/tsgit/issues/35)) ([f298989](https://github.com/scolladon/tsgit/commit/f2989894531927bb83707d7895932f8665f6f077))
* **windows:** strip extended-length prefix in normalizeForCompare ([#46](https://github.com/scolladon/tsgit/issues/46)) ([e5aad39](https://github.com/scolladon/tsgit/commit/e5aad397b99122e0011cee87c609ae435e3abec9))


### Documentation

* **backlog:** close Phase 11 — v1.0.0 shipped ([#23](https://github.com/scolladon/tsgit/issues/23)) ([7986929](https://github.com/scolladon/tsgit/commit/7986929d68325fa1d7489f9f2498de817e65d96d))
* **backlog:** correct stale 5.2/13.4 markers, clarify 11.2 ([#47](https://github.com/scolladon/tsgit/issues/47)) ([5da3b52](https://github.com/scolladon/tsgit/commit/5da3b52a7d462844fdde72543943049c4a5d3e47))
* **claude-md:** codify the 8-step 'apply the workflow' sequence ([#24](https://github.com/scolladon/tsgit/issues/24)) ([f575041](https://github.com/scolladon/tsgit/commit/f5750411ee0066f26ea81346be28aa1bc985976c))
* **claude-md:** tick BACKLOG inside the PR's own commits, not after merge ([#25](https://github.com/scolladon/tsgit/issues/25)) ([1c23aae](https://github.com/scolladon/tsgit/commit/1c23aae81c6737bf6cfe4ba6bbdc903d77f00584))


### Refactor

* perf, secu, architectures and tests ([#45](https://github.com/scolladon/tsgit/issues/45)) ([478e8a3](https://github.com/scolladon/tsgit/commit/478e8a3eec953619f1f75446e72a944b29985e50))

## [1.0.0](https://github.com/scolladon/tsgit/compare/v0.9.0...v1.0.0) (2026-05-17)


### ⚠ BREAKING CHANGES

* drops the re-exports of @internal RuntimeFallback and RepositoryLayoutInput from src/index.{node,browser,default}.ts. The runtime fallback shape was never user-facing — shims build it internally — but consumers importing these types from a public entry point must switch to importing OpenRepositoryOptions / Repository alone (or pin to 0.x).

### Features

* add complete engineering harness ([85d3e1b](https://github.com/scolladon/tsgit/commit/85d3e1ba2d3e1cf7109e4b0ae0c8212c363e2837))
* add phase 10 — repository facade ([c31fb69](https://github.com/scolladon/tsgit/commit/c31fb6970fbe9b58d1c3101f414b5a5ebc0b9671))
* add phase 4 — ports and adapters (hexagonal boundary) ([0a58115](https://github.com/scolladon/tsgit/commit/0a58115c4be5ab26618dbef6defc10d392c38edf))
* **commands:** add phase 9 — tier 1 commands ([588b85d](https://github.com/scolladon/tsgit/commit/588b85d602ee6bc1d57ab8b9428a208629e0e304))
* **domain:** add Phase 1 domain object model ([748e613](https://github.com/scolladon/tsgit/commit/748e6135ed83b3e28cc899ed4deeab9fd931fcba))
* **domain:** add Phase 2 object storage layer ([b4d8e84](https://github.com/scolladon/tsgit/commit/b4d8e84ff1abcaa0cc7abe8e1a2985e2c67e716d))
* **domain:** add Phase 3 — refs and git index ([0796851](https://github.com/scolladon/tsgit/commit/07968510527de836d2b410914928aec5c0155109))
* **domain:** add phase 5 — diff and merge ([27fdef6](https://github.com/scolladon/tsgit/commit/27fdef6cac6ba5b511be654ddafa56e12eca32d3))
* **operators:** add phase 6 — operators ([9ffed36](https://github.com/scolladon/tsgit/commit/9ffed36c92015d78eede93a0f9e5cc78831dd385))
* phase 11 — polish & launch ([eaa48a3](https://github.com/scolladon/tsgit/commit/eaa48a39ccabdac1fe0b8217d142fedd39ae9e1d))
* **primitives:** phase 7 — tier 2 building blocks ([a70e442](https://github.com/scolladon/tsgit/commit/a70e4429fb88392e6cf0708d66ed58efcb7e8faf))
* **transport:** add phase 8 — smart HTTP and middleware ([cae5035](https://github.com/scolladon/tsgit/commit/cae503560b718f5fb788f25483672219f37ad5c6))


### Bug Fixes

* **examples:** correct tree/file mode mapping in try-on-self demo ([7663e68](https://github.com/scolladon/tsgit/commit/7663e6822df9228ec67038e080dd8fa6707e7a57))


### Documentation

* add domain object model design ([6367f61](https://github.com/scolladon/tsgit/commit/6367f61e5f8123877b060e47c89590896e9f192f))
* add Phase 1 implementation plan ([47efc18](https://github.com/scolladon/tsgit/commit/47efc18d1a020aecda6f7d5b2b6d65c592f93301))
* add Phase 10 facade design ([e98baed](https://github.com/scolladon/tsgit/commit/e98baedd7eeb363898b7278c0625d953870c270c))
* add Phase 10 facade implementation plan ([26ae925](https://github.com/scolladon/tsgit/commit/26ae92534b2feca23d59377e7da7b25780d55a0e))
* add Phase 11 launch design ([e815059](https://github.com/scolladon/tsgit/commit/e815059f6378a20bd2d291f1d266094a1bf3771b))
* add Phase 11 launch implementation plan ([2bddba4](https://github.com/scolladon/tsgit/commit/2bddba43d198e6c3b09d7696f10a955382326b84))
* add Phase 2 implementation plan ([1be2d1f](https://github.com/scolladon/tsgit/commit/1be2d1f8b57964bd951f1ff38d10eeeb9f7dba09))
* add Phase 2 object storage design and error extension ADR ([eb92935](https://github.com/scolladon/tsgit/commit/eb9293541a6bf889775da21c5644b788d6a5226d))
* add Phase 3 implementation plan ([2f7d638](https://github.com/scolladon/tsgit/commit/2f7d6388c1b65182863fd3744d1eb5c24258690f))
* add Phase 3 refs and index design document ([72f13c2](https://github.com/scolladon/tsgit/commit/72f13c2645a08deebe31e5c007a4b806159cfb2a))
* add Phase 4 implementation plan ([eacd4e6](https://github.com/scolladon/tsgit/commit/eacd4e61d14bddeb1272fd622246a5262602e703))
* add Phase 4 ports and adapters design document ([b701881](https://github.com/scolladon/tsgit/commit/b701881dba6ba76512da51fd0a1fbf9cb14d556e))
* add Phase 6 operators design document ([ee19f4a](https://github.com/scolladon/tsgit/commit/ee19f4a274e32b3d6f9c9c2dca34706268b7613a))
* add Phase 6 operators implementation plan ([88644e4](https://github.com/scolladon/tsgit/commit/88644e41d3f0c99bd664745b79f23faadc999238))
* add Phase 7 primitives design document ([735451c](https://github.com/scolladon/tsgit/commit/735451c87aaa3ce1125b446b18a588394aca5247))
* add Phase 7 primitives implementation plan ([cda556b](https://github.com/scolladon/tsgit/commit/cda556bee69f858f15e70faa00e829ed1484421a))
* add Phase 8 transport design document ([5effa63](https://github.com/scolladon/tsgit/commit/5effa63b6a9f07b8420f1c071120303ba687d10b))
* add Phase 8 transport implementation plan ([68b7814](https://github.com/scolladon/tsgit/commit/68b7814ace69a494e585bfd8688f05c118a4f1d1))
* add Phase 9 commands design ([727691a](https://github.com/scolladon/tsgit/commit/727691a37599144a256cc89a7e0e6c4296063844))
* add Phase 9 commands implementation plan ([8f3af36](https://github.com/scolladon/tsgit/commit/8f3af367c62d83f3a7301534981207511927bb80))
* add v1 backlog ([56067cf](https://github.com/scolladon/tsgit/commit/56067cf554e2b9e7c792d71676bd330fd070d392))
* **backlog:** add post-v1 work items for Phase 12–17 + Phase 11 admin tail ([1a7cded](https://github.com/scolladon/tsgit/commit/1a7cded39c4037549480f0265cae83fb987b97d7))
* document mandatory development workflow in CLAUDE.md ([4afbf62](https://github.com/scolladon/tsgit/commit/4afbf62b0802edd9f8a72bca3e081ecae8d37e22))
