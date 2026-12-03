# aiwenji Development & Release Guide

## Default prompt updates

Changes to built-in prompts affect the responses users receive. When updating a default prompt, bump the patch version (for example, `1.1.0` → `1.1.1`) and add the new entry at the top of `RELEASES` in [`app.js`](./app.js). If the release already includes a minor or major version bump, include the prompt change in that release entry.

Write a short Chinese `note` describing the change users will see, such as `中译英和英译中默认省略例句`. The app reads its version from the first `RELEASES` entry and uses that note in the update toast shown when returning users open the new version.
