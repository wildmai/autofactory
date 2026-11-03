# textkit

Small text helpers and a word-count command line tool. No dependencies; Node.js 22 or later.

## Library

```js
import { capitalizeFirst, truncate } from './src/strings.js';
import { paginate } from './src/paginate.js';

capitalizeFirst('hello');          // 'Hello'
truncate('hello world', 5);   // 'hello…'
paginate(items, 1, 10);       // the first ten items; pages start at 1
```

## Command line

```sh
node src/cli.js count notes.txt   # prints the number of words in notes.txt
```

## Development

```sh
npm test
```
