import { describe, expect, it } from 'vitest';
import { refusalOf } from '../application/config-lock-fixtures.js';
import { BARE_LAYOUT, linkAt, OUTSIDE_FILES, openWide, THEIRS } from './linked-config-fixtures.js';

const LOCAL_CONFIG = '/w/common/config';
const SETTING = { key: 'a.b', value: 'ours' } as const;

describe('a repository config that is a link, on a file system that reaches past the repository', () => {
  describe.each(Object.entries(OUTSIDE_FILES))('Given a link to the %s file', (_, target) => {
    describe('When a setting of the repository is written', () => {
      it('Then it is refused and that file is left as it was', async () => {
        // Arrange
        const { fs, repo } = await openWide([target]);
        await linkAt(fs, LOCAL_CONFIG, target);
        const sut = repo.config.set;

        // Act
        const result = await refusalOf(sut(SETTING));

        // Assert
        expect(result).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: target });
        expect(await fs.readUtf8(target)).toBe(THEIRS);
        expect(await fs.exists(`${target}.lock`)).toBe(false);
      });
    });
  });

  describe.each(['/w/repo/kept', '/w/admin/kept', '/w/common/kept'])(
    'Given a link to %s, inside the repository',
    (target) => {
      describe('When a setting of the repository is written', () => {
        it('Then that file holds it', async () => {
          // Arrange
          const { fs, repo } = await openWide([target]);
          await linkAt(fs, LOCAL_CONFIG, target);
          const sut = repo.config.set;

          // Act
          await sut(SETTING);

          // Assert
          expect(await fs.readUtf8(target)).toBe(`${THEIRS}[a]\n\tb = ours\n`);
        });
      });
    },
  );

  describe('Given a bare repository whose config is a link to the global file', () => {
    describe('When a setting of the repository is written', () => {
      it('Then it is refused and that file is left as it was', async () => {
        // Arrange
        const target = OUTSIDE_FILES.home;
        const { fs, repo } = await openWide([target], { layout: BARE_LAYOUT });
        await linkAt(fs, LOCAL_CONFIG, target);
        const sut = repo.config.set;

        // Act
        const result = await refusalOf(sut(SETTING));

        // Assert
        expect(result).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: target });
        expect(await fs.readUtf8(target)).toBe(THEIRS);
      });
    });
  });

  describe.each([
    { root: 'work tree', home: '/w/repo' },
    { root: 'git directory', home: '/w/admin' },
    { root: 'common directory', home: '/w/common' },
  ])(
    'Given a home directory that is the $root, the config a link to the global file',
    ({ home }) => {
      describe('When a setting of the repository is written', () => {
        it('Then that file holds it', async () => {
          // Arrange
          const target = `${home}/.gitconfig`;
          const { fs, repo } = await openWide([target], { home });
          await linkAt(fs, LOCAL_CONFIG, target);
          const sut = repo.config.set;

          // Act
          await sut(SETTING);

          // Assert
          expect(await fs.readUtf8(target)).toBe(`${THEIRS}[a]\n\tb = ours\n`);
        });
      });
    },
  );

  describe('Given a global file that is a link to another file of the user', () => {
    describe('When a global setting is written', () => {
      it('Then the file it leads to holds it', async () => {
        // Arrange
        const { fs, repo } = await openWide([OUTSIDE_FILES.home]);
        await fs.mkdir('/w/home/.config/git');
        await linkAt(fs, OUTSIDE_FILES.xdg, OUTSIDE_FILES.home);
        const sut = repo.config.set;

        // Act
        await sut({ ...SETTING, scope: 'global' });

        // Assert
        expect(await fs.readUtf8(OUTSIDE_FILES.home)).toContain('[a]\n\tb = ours\n');
      });
    });
  });
});
