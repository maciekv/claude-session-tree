import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeAction, program } from '../core/agents';

/**
 * program() names only the program of a shell command — the row may be on a shared screen, so
 * never an argument, a value or a comment. When it is not certain which word is the program,
 * nothing (undefined).
 */
const cases = (list: [string, string | undefined][]) => {
  for (const [command, expected] of list) assert.equal(program(command), expected, JSON.stringify(command));
};

test('program: an array element assignment is skipped like NAME=value', () => {
  cases([
    ['TOK[0]=abc123 curl x', 'curl'],
    ['arr[1]+=s make', 'make'],
    ['PASS[1]=/srv/hunter2 psql -h db', 'psql'],
    ['arr["a b"]=secret make', 'make'],
    ['env arr[1]=s npm', 'npm'],
    // a substitution in the index or value: its quotes are not followed
    ['arr[$i]=x make', undefined],
  ]);
});

test('program: an index with a space — the shell reads one word, so neither piece is shown', () => {
  cases([
    ['arr[a b]=secret make', undefined],
    ['cfg[ /x/Klinika ]=1 make', undefined],
    ['env cfg[ /x/Klinika ]=1 node', undefined],
    // after the program it is an argument and changes nothing
    ['echo a[1 2]=3', 'echo'],
  ]);
});

test('program: a word with "=" that is no known assignment is never shown, not even its file name', () => {
  cases([
    ['HASŁO=x psql', undefined],
    ['HASŁO=/srv/tajne psql', undefined],
    ['x=1 ZAŻÓŁĆ=2 npm', undefined],
    ['env A.B=x npm', undefined],
    ['env 1A=secret npm', undefined],
    ['FOO.BAR=x make', undefined],
    ['a[x[1]]=v make', undefined],
    ['-x=1 cmd', undefined],
  ]);
});

test('program: a leading comment is never shown', () => {
  cases([
    ['#x\ncmd', undefined],
    ['#jan.kowalski@x.pl\nnpm test', undefined],
    ['#/Users/jan/Klinika Nowak\nnpm test', undefined],
    ['# note\nnpm test', undefined],
    ['#!/bin/zsh\nnpm test', undefined],
    ['A=1 #x', undefined],
  ]);
});

test('program: ordinary commands keep their program', () => {
  cases([
    ['A=1 B=2 npm test', 'npm'],
    ['arr+=(x) cmd', 'cmd'],
    ['PATH+=:/Users/jan/Klinika make', 'make'],
    ['env TOKEN=abc /usr/local/bin/php -r "echo 1;"', 'php'],
    ['./scripts/deploy.sh --prod', 'deploy.sh'],
    ['git log --format=%H', 'git'],
    ['[ -f x ] && make', '['],
  ]);
});

test('program: an option of env / time that may take a separate argument hides the program', () => {
  // the argument would be shown as the program: a folder, a file or a variable name
  cases([
    ['env --chdir /x/Klinika node', undefined],
    ['env --unset NAME node', undefined],
    ['env -P /x node', undefined],
    ['env -u NAME node', undefined],
    ['time --output /x/t.log make', undefined],
    ['time -f %e make', undefined],
  ]);
  // with "=" the value is part of the option and skipped with it
  cases([
    ['env --chdir=/x node', 'node'],
    ['time --output=/x make', 'make'],
  ]);
});

test('program: the Bash row shows the program, not an array value or a comment', () => {
  const bash = (command: string) =>
    describeAction(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), 'Bash');
  assert.equal(bash('TOK[0]=abc123 curl https://example.com'), 'Bash: curl');
  assert.equal(bash('HASŁO=tajne123 psql'), 'Bash');
  assert.equal(bash('#jan.kowalski@x.pl\nnpm test'), 'Bash');
});
