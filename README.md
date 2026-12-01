# Meal Matey

Your kitchen mate: plans the week around everyone you cook for, writes the shopping list and keeps track of the pantry.

- `public/` is the site Netlify serves (mealmatey.com). No build step.
- `src/` holds the standalone layer (sign-in, Supabase storage, Claude proxy client) that `build.py` adds to the app page.
- `supabase/` holds the database schema and the `claude` edge function.

Rebuild after changing the app page: `python3 build.py <app index.html> <supabase url> <anon key>`.
