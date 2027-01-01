# Scripts

A script is the body of an async function. A single expression gives its value, a longer script gives what it returns. This page has what works on both platforms. iOS has more: see `~/.devicedock/skyroom/*/skills/skyroom/reference/api.md`.

```js
await app.getByTestId('email').fill('ada@example.com');
await app.getByRole('button', { name: 'Continue' }).tap();
await expect(app.getByText('Check your inbox')).toBeVisible({ timeout: 10_000 });
```

## The screen as text

`await app.snapshot()` lists what is on screen, one element per line: `e12 button "Save" #save-button disabled`. `{ all: true }` adds what is off screen. A ref such as `e12` works for as long as the element exists. On Android, `covered by …` says what a tap would hit instead.

When a script fails on Android, the result has the screen too.

## Finding elements

| Locator                                                                       | Finds                                                                                           |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `app.getByTestId(id)`                                                         | The `testID` of React Native, or the ID of a native view.                                       |
| `app.getByRole(role, { name, exact, selected, disabled })`                    | `button`, `link`, `textbox`, `tab`, `switch`, `checkbox`, `heading`, `text`, `image` and so on. |
| `app.getByText(text)`, `getByLabel(text)`, `getByPlaceholder(text)`           | By name or placeholder. Part of it is enough, unless you add `{ exact: true }`.                 |
| `app.ref('e12')`                                                              | An element of an earlier snapshot.                                                              |
| `.first()`, `.last()`, `.nth(i)`, `.filter({ hasText, hasNotText, visible })` | Some of the matches.                                                                            |

A text can be a RegExp. An action needs exactly one match.

## Acting

`tap()`, `longPress({ duration })`, `fill(text)`, `type(text)`, `press(key)`, `swipe(direction)`, `dragTo(locator)` and `scrollIntoView()`. They wait until the element is there, on screen, enabled, standing still and not covered, for 5 seconds or `{ timeout }`.

Without an element: `app.tap(x, y)`, `app.swipe(x0, y0, x1, y1)`, `app.type(text)`, `app.press(key)` and `app.scrollTo(locator)`, in points. On Android, `app.goBack()` presses the back button.

## Checking

`await expect(locator)` tries again until it holds: `toBeVisible`, `toBeHidden`, `toBeEnabled`, `toBeDisabled`, `toBeSelected`, `toBeChecked`, `toBeFocused`, `toBeAttached`, `toHaveText`, `toContainText`, `toHaveValue`, `toHaveCount`, each also after `.not`. `expect(value)` has `toBe`, `toEqual`, `toContain`, `toMatch` and the like.

To read: `text()`, `value()`, `count()`, `isVisible()`, `isEnabled()`, `info()` and `waitFor({ state })`.

## Waiting

Locators wait by themselves. `app.waitForIdle()` waits for a still picture, and `sleep(ms)` for a time.
