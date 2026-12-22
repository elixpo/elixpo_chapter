"""Host tests for Snake's pure game logic (apps_market/snake/src/game.py)."""

import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def load(relative_path, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


g = load("apps_market/snake/src/game.py", "snake_game_under_test")


class InitialSnakeTest(unittest.TestCase):
    def test_initial_snake_layout_and_bounds(self):
        snake = g.initial_snake()
        self.assertEqual(len(snake), 4)
        # Head-first, facing right: columns step down by 1 on the same row.
        hc, hr = snake[0]
        self.assertEqual(snake, [(hc - i, hr) for i in range(4)])
        for c, r in snake:
            self.assertTrue(0 <= c < g.COLS)
            self.assertTrue(0 <= r < g.ROWS)


class StepTest(unittest.TestCase):
    def _reset_seed(self, seed=1):
        old_seed = g._seed
        g._seed = seed
        self.addCleanup(setattr, g, "_seed", old_seed)

    def test_move_empty_cell(self):
        snake = [(10, 8), (9, 8), (8, 8), (7, 8)]
        food = (0, 0)
        new_snake, new_food, new_score, new_step, ate, died = g.step(
            snake, (1, 0), food, 3, g.STEP_SEC0
        )
        self.assertEqual(len(new_snake), len(snake))
        self.assertEqual(new_snake[0], (11, 8))
        self.assertEqual(new_snake[1:], snake[:-1])
        self.assertEqual(new_food, food)
        self.assertEqual(new_score, 3)
        self.assertEqual(new_step, g.STEP_SEC0)
        self.assertFalse(ate)
        self.assertFalse(died)

    def test_eating_grows_scores_places_food_and_decays_step(self):
        self._reset_seed(7)
        snake = [(10, 8), (9, 8), (8, 8), (7, 8)]
        food = (11, 8)
        new_snake, new_food, new_score, new_step, ate, died = g.step(
            snake, (1, 0), food, 2, g.STEP_SEC0
        )
        self.assertTrue(ate)
        self.assertFalse(died)
        self.assertEqual(len(new_snake), len(snake) + 1)
        self.assertEqual(new_snake[0], food)
        self.assertEqual(new_score, 3)
        self.assertAlmostEqual(new_step, g.STEP_SEC0 * g.STEP_DECAY)
        self.assertNotIn(new_food, new_snake)
        self.assertTrue(0 <= new_food[0] < g.COLS)
        self.assertTrue(0 <= new_food[1] < g.ROWS)

    def test_eating_clamps_step_at_floor(self):
        self._reset_seed(7)
        snake = [(10, 8), (9, 8), (8, 8), (7, 8)]
        _, _, _, new_step, ate, died = g.step(
            snake, (1, 0), (11, 8), 0, g.STEP_FLOOR
        )
        self.assertTrue(ate)
        self.assertFalse(died)
        self.assertEqual(new_step, g.STEP_FLOOR)

    def test_wall_collisions(self):
        cases = [
            ("left", [(0, 5), (1, 5)], (-1, 0)),
            ("right", [(g.COLS - 1, 5), (g.COLS - 2, 5)], (1, 0)),
            ("top", [(5, 0), (5, 1)], (0, -1)),
            ("bottom", [(5, g.ROWS - 1), (5, g.ROWS - 2)], (0, 1)),
        ]
        for wall, snake, direction in cases:
            with self.subTest(wall=wall):
                new_snake, new_food, new_score, new_step, ate, died = g.step(
                    snake, direction, (12, 12), 4, g.STEP_SEC0
                )
                self.assertTrue(died)
                self.assertFalse(ate)
                self.assertEqual(new_snake, snake)
                self.assertEqual(new_food, (12, 12))
                self.assertEqual(new_score, 4)
                self.assertEqual(new_step, g.STEP_SEC0)

    def test_self_collision(self):
        # Head at (6, 5) moving left steps onto body cell (5, 5).
        snake = [(6, 5), (6, 6), (5, 6), (5, 5), (5, 4)]
        new_snake, new_food, new_score, new_step, ate, died = g.step(
            snake, (-1, 0), (0, 0), 5, g.STEP_SEC0
        )
        self.assertTrue(died)
        self.assertFalse(ate)
        self.assertEqual(new_snake, snake)
        self.assertEqual(new_food, (0, 0))
        self.assertEqual(new_score, 5)
        self.assertEqual(new_step, g.STEP_SEC0)

    def test_moving_into_tail_without_eating_is_a_collision(self):
        # The head turns left into the tail before a non-eating move drops it.
        snake = [(6, 5), (6, 6), (5, 6), (5, 5)]
        food = (0, 0)
        result = g.step(snake, (-1, 0), food, 5, g.STEP_SEC0)
        self.assertEqual(result, (snake, food, 5, g.STEP_SEC0, False, True))


class RandomFoodTest(unittest.TestCase):
    def test_random_food_avoids_snake_and_is_deterministic(self):
        old_seed = g._seed
        self.addCleanup(setattr, g, "_seed", old_seed)

        snake = [(c, 5) for c in range(10)] + [(5, r) for r in range(10)]
        occupied = set(snake)

        g._seed = 42
        first_run = []
        for _ in range(100):
            cell = g.random_food(snake)
            self.assertNotIn(cell, occupied)
            self.assertTrue(0 <= cell[0] < g.COLS)
            self.assertTrue(0 <= cell[1] < g.ROWS)
            first_run.append(cell)

        g._seed = 42
        second_run = [g.random_food(snake) for _ in range(100)]
        self.assertEqual(first_run, second_run)


if __name__ == "__main__":
    unittest.main()
