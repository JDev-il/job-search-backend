---
applyTo: 'src/migrations/**/*.ts'
---

# Migration rules

- File and class are named `<Name><timestamp>`; the class sets a matching `name` property and implements both `up` and `down`.
- The newest migration uses `IF NOT EXISTS` and `IF EXISTS`, so running it twice is harmless. Keep that.
- Foreign keys are written in SQL with an explicit `ON DELETE`. Entities carry no relations.
- Use plain `varchar` for status-like values, never a database enum.
- Deploys run no migrations. A header comment should say which database it must run on first.
