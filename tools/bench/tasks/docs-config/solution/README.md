# textkit

Small text helpers and a word-count command line tool. No dependencies; Node.js 22 or later.

## Library

```js
import { capitalize, truncate } from './src/strings.js';
import { paginate } from './src/paginate.js';

capitalize('hello');          // 'Hello'
truncate('hello world', 5);   // 'hello…'
paginate(items, 1, 10);       // the first ten items; pages start at 1
```

## Command line

```sh
node src/cli.js count notes.txt   # prints the number of words in notes.txt
```

## Configuration

| Variable | Default | Controls |
| --- | --- | --- |
| `TEXTKIT_RETRIES` | `3` | How many times `withRetry` retries a failing call |
| `TEXTKIT_TIMEOUT_MS` | `5000` | Timeout in milliseconds |

## Development

```sh
npm test
```
