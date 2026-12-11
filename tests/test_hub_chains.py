"""BC3: chains inferred from git facts, for any project. Invented machines, projects and codes."""
import hashlib
import json
import unittest
from unittest.mock import patch

from tests import test_hub_store as base

BASE, WORK, MORE, DOCS = "ba5e000000", "a000000001", "a000000002", "d0c5000000"
DAY = 86400


class ChainCase(unittest.TestCase):
    setUp = base.StoreTests.setUp
    open_store = base.StoreTests.open_store
    event = base.StoreTests.event
    header = base.StoreTests.header

    def report(self, host, *trees, trunk=(BASE,), project="p" , now=100, epoch="a" * 32, repo="lab", store=None):
        """One machine's report of one project. trunk None: not known yet."""
        repos = [self.project(*trees, trunk=trunk, project=project, repo=repo)] if trees else []
        self.send(host, {"repos": repos}, now=now, epoch=epoch, store=store)

    def project(self, *trees, trunk=(BASE,), project="p", repo="lab"):
        return {"repo": repo, "main_head": None, "worktrees": list(trees),
                "project": project and hashlib.sha1(project.encode()).hexdigest()[:12],
                "main_codes": None if trunk is None else list(trunk)}

    def send(self, host, value, now=100, epoch="a" * 32, store=None, kind="git.worktrees"):
        store = store or self.hub
        seq = store.last_seq(host) + 1
        header = dict(self.header(last=seq, epoch=epoch), host_id=host)
        event = self.event(seq, kind, value, host_id=host, epoch=epoch, source={"adapter": "sampler", "version": "1"})
        self.assertEqual(store.ingest(host, header, [json.dumps(event)], seq - 1, now), (1, 0, False))

    def tree(self, branch="mn/lane-1", code=WORK, work="ahead", active=False, kind="linked", missing=False, name="lane-x"):
        key = "%s %s %s" % (branch, kind, name)
        return {"id": hashlib.sha1(key.encode()).hexdigest()[:12], "name": name, "kind": kind, "branch": branch,
                "detached": None if branch else "0123abc", "missing": missing, "head_mtime": 50.0, "head": None,
                "code": code, "work": work, "active": active}

    def copy(self, code=WORK, active=True, **kwargs):
        return self.tree(branch=None, code=code, active=active, **kwargs)

    def links(self, now=100, store=None):
        return [(e["host_id"], e["data"]["to_host"], e["data"]["label"])
                for e in reversed((store or self.hub).snapshot(now, 3)["handoffs"])]

    def states(self):
        row = self.hub.db.execute("SELECT value FROM meta WHERE key='inferred_chains_2'").fetchone()
        return json.loads(row[0]) if row else {}

    def lanes(self):
        return {key.split("\n")[1] for key in self.states()}


class StoryTests(ChainCase):
    """Whole jobs, as people really work."""
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_lead_builder_reviewer_and_lead_on_three_machines(self):
        # The lead commits a brief; the builder's clone stays at it, uncommitted.
        self.report("alpha", self.tree(code=MORE))
        self.assertEqual(self.links(), [])
        self.report("beta", self.tree(code=MORE, kind="clone", active=True))
        self.assertEqual(self.links(), [("alpha", "beta", "build-lane-1")])
        self.report("alpha", self.tree(code=WORK))
        self.report("gamma", self.copy(WORK, kind="clone"))
        self.assertEqual(self.links()[1:], [("beta", "gamma", "review-lane-1")])
        # Review fails, the lane moves on and is reviewed again: nothing repeats.
        self.report("alpha", self.tree(code="a000000003"))
        self.report("gamma", self.copy("a000000003", kind="clone"))
        self.assertEqual(len(self.links()), 2)
        # Merged, and the trunk has already moved on when it is next read.
        self.report("alpha", self.tree(code="a000000003", work="in"), trunk=(DOCS, "a000000003", MORE, BASE))
        self.assertEqual(self.links()[2:], [("gamma", "alpha", "merge-lane-1")])
        self.report("alpha", self.tree(code="a000000003", work="in"), trunk=("d0c5000001", DOCS, "a000000003"))
        self.report("beta", self.tree(code=MORE, work="in", kind="clone", active=True))
        self.assertEqual(len(self.links()), 3)

    def test_builder_and_reviewer_copies_without_a_trunk_are_still_linked(self):
        self.report("alpha", self.tree(code=MORE))
        self.report("beta", self.tree(code=MORE, work=None, kind="clone", active=True), trunk=None)
        self.report("alpha", self.tree(code=WORK))
        self.report("gamma", self.copy(WORK, work=None, kind="clone"), trunk=None)
        self.report("alpha", self.tree(code=WORK, work="in"), trunk=(WORK, MORE, BASE))
        self.assertEqual(self.links(), [("alpha", "beta", "build-lane-1"), ("beta", "gamma", "review-lane-1"),
                                        ("gamma", "alpha", "merge-lane-1")])

    def test_everything_on_one_machine_with_a_rebase_and_the_branch_deleted(self):
        main = self.tree("main", BASE, "new", kind="main")
        self.report("alpha", main, self.tree(code=BASE, work="new", active=True))
        self.assertEqual(self.links(), [("alpha", "alpha", "build-lane-1")])
        self.report("alpha", main, self.tree(active=True), self.copy(WORK))
        self.assertEqual(self.links()[1:], [("alpha", "alpha", "review-lane-1")])
        self.report("alpha", self.tree("main", WORK, "new", kind="main"), trunk=(WORK, DOCS, BASE))
        self.assertEqual(self.links()[2:], [("alpha", "alpha", "merge-lane-1")])

    def test_built_on_one_machine_and_merged_on_another(self):
        self.report("beta", self.tree(active=True))
        self.report("alpha", self.tree("main", WORK, "new", kind="main"), trunk=(WORK, BASE))
        self.assertEqual(self.links(), [("beta", "beta", "build-lane-1"), ("beta", "alpha", "merge-lane-1")])
        self.report("beta", self.tree(work="in"), trunk=(WORK, BASE))
        self.assertEqual(len(self.links()), 2)

    def test_work_planned_at_home_then_handed_to_a_builder(self):
        self.report("alpha", self.tree(active=True))
        self.report("beta", self.tree(active=True, kind="clone"))
        self.assertEqual(self.links(), [("alpha", "alpha", "build-lane-1"), ("alpha", "beta", "build-lane-1")])
        self.report("gamma", self.tree(active=True, kind="clone"))
        self.report("beta")
        self.assertEqual(len(self.links()), 2)

    def test_no_second_build_after_a_review_or_a_merge(self):
        self.report("alpha", self.tree(active=True), self.copy(WORK))
        self.report("beta", self.tree(active=True, kind="clone"))
        self.assertEqual([label for _, _, label in self.links()], ["build-lane-1", "review-lane-1"])
        self.report("alpha", self.tree(work="in"), trunk=(WORK,))
        self.report("gamma", self.tree(active=True, kind="clone"))
        self.assertEqual([label for _, _, label in self.links()][2:], ["merge-lane-1"])

    def test_two_projects_with_one_branch_name_stay_apart(self):
        self.report("alpha", self.tree(active=True), project="p")
        self.report("beta", self.tree(code=MORE, active=True), project="q")
        self.assertEqual(self.links(), [("alpha", "alpha", "build-lane-1"), ("beta", "beta", "build-lane-1")])
        chains = {e["data"]["chain"] for e in self.hub.snapshot(100, 3)["handoffs"]}
        self.assertEqual(len(chains), 2)
        self.report("beta", self.tree(code=MORE, work="in"), project="q", trunk=(MORE, WORK))
        self.assertEqual(self.links()[2:], [("beta", "beta", "merge-lane-1")])

    def test_a_review_copy_of_another_project_is_not_a_review(self):
        self.report("alpha", self.tree(active=True), project="p")
        self.report("beta", self.copy(WORK), project="q")
        self.assertEqual(len(self.links()), 1)

    def test_a_merged_job_left_open_never_starts_again_by_itself(self):
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(active=True, work="in"), trunk=(WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1", "merge-lane-1"])
        for day in range(1, 6):
            for trunk in ((DOCS,), (BASE, DOCS)):
                self.report("alpha", self.tree(active=True, work="in"), trunk=trunk, now=100 + day * DAY - 10)
            self.report("alpha", self.tree(active=False, work="in"), trunk=(DOCS,), now=100 + day * DAY - 5)
        self.hub = self.open_store()
        self.report("alpha", self.tree(active=True, work="ahead"), trunk=(DOCS,), now=100 + 5 * DAY)
        self.assertEqual(self.links(now=100 + 5 * DAY), [])

    def test_new_work_on_a_merged_branch_is_a_new_chain(self):
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(active=True, work="new"), trunk=(WORK, BASE))
        self.report("alpha", self.tree(active=True, code=MORE), trunk=(WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1", "merge-lane-1", "build-lane-1"])
        self.report("alpha", self.tree(code=MORE, work="in"), trunk=(MORE, WORK, BASE))
        self.assertEqual([x[2] for x in self.links()][3:], ["merge-lane-1"])

    def test_a_train_of_jobs_merges_each_of_them(self):
        self.report("alpha", *[self.tree("mn/a%d" % n, "a00000000%d" % n, active=True) for n in range(3)])
        self.report("alpha", trunk=("a000000002", "a000000001", "a000000000", BASE),
                    *[self.tree("main", "a000000002", "new", kind="main")])
        self.assertEqual(sorted(x[2] for x in self.links()),
                         ["build-a0", "build-a1", "build-a2", "merge-a0", "merge-a1", "merge-a2"])


    def test_a_job_stacked_on_another_waits_for_work_of_its_own(self):
        a = self.tree("mn/a", WORK, active=True)
        self.report("alpha", a)
        self.report("alpha", a, self.tree("mn/b", WORK, active=True))
        self.assertEqual([x[2] for x in self.links()], ["build-a"])
        # The one beneath moves on: the one above still has nothing of its own.
        self.report("alpha", self.tree("mn/a", "a000000009", active=True), self.tree("mn/b", WORK, active=True))
        self.report("alpha", self.tree("mn/a", "a000000009", work="in"), self.tree("mn/b", WORK, active=True, work="in"),
                    trunk=("a000000009", WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-a", "merge-a"])
        self.report("alpha", self.tree("mn/b", MORE, active=True), trunk=("a000000009", WORK, BASE))
        self.report("alpha", self.tree("mn/b", MORE, work="in"), trunk=(MORE, "a000000009", WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-a", "merge-a", "build-b", "merge-b"])

    def test_a_job_that_takes_in_a_helpers_work_still_gets_its_merge(self):
        for own in (False, True):
            with self.subTest(own_commit_first=own):
                self.hub = self.open_store(self.temp / str(own) / "hub.sqlite")
                first = self.tree("mn/feature", MORE if own else BASE, "ahead" if own else "new", active=True)
                self.report("alpha", first)
                self.report("alpha", first, self.tree("mn/helper", WORK, active=True))
                self.report("alpha", self.tree("mn/feature", WORK, active=True), self.tree("mn/helper", WORK))
                self.report("alpha", self.tree("mn/feature", WORK, "in"), trunk=("3e46e00000", WORK, BASE))
                self.assertEqual(sorted(x[2] for x in self.links()),
                                 ["build-feature", "build-helper", "merge-feature", "merge-helper"])

    def test_a_job_cut_from_an_earlier_version_of_another_waits_too(self):
        self.report("alpha", self.tree("mn/a", WORK, active=True))
        self.report("alpha", self.tree("mn/a", MORE, active=True))
        self.report("beta", self.tree("mn/b", WORK, active=True))
        self.report("alpha", self.tree("mn/a", MORE, "in"), trunk=(MORE, WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-a", "merge-a"])

    def test_a_copy_still_open_from_anothers_review_is_not_this_jobs(self):
        a, later = self.tree("mn/a", WORK, active=True), self.tree("mn/a", MORE, active=True)
        self.report("alpha", a)
        self.report("gamma", self.copy(WORK))
        self.report("alpha", a, self.tree("mn/b", WORK))
        self.report("beta", self.tree("mn/b", WORK, active=True, kind="clone"))
        self.report("alpha", later, self.tree("mn/b", WORK))
        self.report("alpha", later, self.tree("mn/b", "b000000001"))
        self.assertEqual([x[2] for x in self.links()], ["build-a", "review-a", "build-b"])
        self.report("gamma", self.copy("b000000001"))
        self.assertEqual([x[2] for x in self.links()][3:], ["review-b"])

    def test_a_branch_used_again_on_another_machine_is_a_new_chain_there(self):
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree("main", WORK, "new", kind="main"), trunk=(WORK, BASE))
        self.report("beta", self.tree(code=MORE, active=True), trunk=(WORK, BASE))
        self.report("beta", self.tree("main", MORE, "new", kind="main"), trunk=(MORE, WORK, BASE))
        self.assertEqual(self.links()[2:], [("beta", "beta", "build-lane-1"), ("beta", "beta", "merge-lane-1")])

    def test_a_builders_clone_left_at_home_never_takes_the_job_back(self):
        clone = self.tree(code=MORE, kind="clone", active=True)
        self.report("alpha", self.tree(active=True), clone)
        self.report("alpha", clone)
        self.report("alpha", clone, trunk=(MORE, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1"])
        self.report("alpha", clone, trunk=("3e46e00000", WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1", "merge-lane-1"])

    def test_a_job_first_seen_at_its_builder_finds_its_home_later(self):
        self.report("beta", self.tree(code=BASE, work="new", kind="clone", active=True))
        self.report("alpha", self.tree(active=True))
        self.report("gamma", self.copy())
        self.report("alpha", self.tree(work="in"), trunk=(WORK, BASE))
        self.assertEqual(self.links(), [("beta", "beta", "build-lane-1"), ("beta", "gamma", "review-lane-1"),
                                        ("gamma", "alpha", "merge-lane-1")])

    def test_a_job_under_another_is_still_reviewed(self):
        self.report("alpha", self.tree("mn/a", WORK, active=True))
        self.report("alpha", self.tree("mn/a", WORK, active=True), self.tree("mn/b", WORK, active=True))
        self.report("gamma", self.copy(WORK))
        self.assertEqual([x[2] for x in self.links()], ["build-a", "review-a"])

    def test_a_merge_the_trunk_list_does_not_show_is_believed_from_home(self):
        for work in ("in", "new"):
            with self.subTest(work):
                self.hub = self.open_store(self.temp / work / "hub.sqlite")
                self.report("alpha", self.tree(active=True))
                self.report("alpha", self.tree(code=MORE, work=work), trunk=(DOCS,))
                self.assertEqual(len(self.links()), 1, "another change is not the job")
                self.report("alpha", self.tree(work=work), trunk=None)
                self.assertEqual(self.links()[1:], [("alpha", "alpha", "merge-lane-1")])

    def test_merging_from_a_checkout_of_the_job_is_not_building_it(self):
        self.report("alpha", self.tree(active=True))
        self.report("beta", self.tree(active=True, work="new"), trunk=(WORK, BASE))
        self.assertEqual(self.links(), [("alpha", "alpha", "build-lane-1"), ("alpha", "beta", "merge-lane-1")])

    def test_a_merged_job_opened_for_the_first_time_is_not_a_new_one(self):
        self.report("alpha", self.tree())
        self.report("alpha", self.tree(work="new"), trunk=(WORK, BASE))
        self.report("alpha", self.tree(work="new", active=True), trunk=(WORK, BASE))
        self.assertEqual(self.links(), [])

    def test_a_merged_job_is_remembered_while_its_machine_is_off_for_days(self):
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(active=True, work="new"), trunk=(WORK, BASE))
        later = 100 + 6 * DAY
        self.hub.prune(later - 1)
        self.report("alpha", self.tree(active=False, work="new"), trunk=(WORK, BASE), now=later)
        self.report("alpha", self.tree(active=True, work="new"), trunk=(WORK, BASE), now=later + 1)
        self.assertEqual(self.links(now=later + 1), [])


class BuildTests(ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_nothing_is_drawn_without_every_part_of_the_evidence(self):
        for name, tree in (("idle", self.tree()), ("in the trunk", self.tree(active=True, work="in")),
                           ("old work", self.tree(active=True, work="old")),
                           ("unknown standing", self.tree(active=True, work=None)),
                           ("unknown code", self.tree(active=True, code=None)),
                           ("gone", self.tree(active=True, missing=True)),
                           ("detached", self.copy())):
            with self.subTest(name):
                self.hub = self.open_store(self.temp / name.replace(" ", "-") / "hub.sqlite")
                self.report("alpha", tree)
                self.assertEqual(self.links(), [])

    def test_ahead_also_means_ahead_of_every_other_machine(self):
        self.report("beta", self.tree("main", WORK, "new", kind="main"), trunk=(WORK, BASE))
        self.report("alpha", self.tree(active=True), trunk=(BASE,))
        self.assertEqual(self.links(), [])

    def test_without_trunk_codes_nothing_is_ahead(self):
        self.report("alpha", self.tree(active=True), trunk=None)
        self.assertEqual(self.links(), [])
        self.report("alpha", self.tree(active=True))
        self.assertEqual(len(self.links()), 1)

    def test_default_branches_hidden_branches_and_empty_lanes_are_ignored(self):
        for branch in ("main", "master", "trunk", "develop", "dev", "HEAD", "hidden", "mn/___"):
            self.report("alpha", self.tree(branch, active=True))
        self.assertEqual((self.links(), self.lanes()), ([], set()))

    def test_lane_names_are_the_last_part_cleaned_and_short(self):
        self.report("alpha", self.tree("Feat/Big_Fix." + "x" * 50, active=True))
        self.assertEqual(self.links(), [("alpha", "alpha", "build-" + ("bigfix" + "x" * 50)[:40])])

    def test_the_event_is_the_hubs_own_and_names_its_chain_and_project_folder(self):
        self.report("alpha", self.tree(active=True), repo="my lab")
        event = self.hub.snapshot(100, 3)["handoffs"][0]
        key = hashlib.sha1(b"p").hexdigest()[:12] + "\nmn/lane-1"
        self.assertEqual(event["data"], {"to_host": "alpha", "label": "build-lane-1", "inferred": True, "repo": "my lab",
                                         "chain": hashlib.sha1(key.encode()).hexdigest()[:12]})
        self.assertEqual((event["provenance"], event["source"], event["host_seq"], event["host_id"]),
                         ("inferred", {"adapter": "hub", "version": "1"}, None, "alpha"))

    def test_a_builder_elsewhere_is_preferred_and_the_latest_one_wins(self):
        self.report("beta", self.tree(kind="clone", active=True, code=None))
        self.report("gamma", self.tree(kind="clone", active=True, code=None))
        self.report("alpha", self.tree(active=True))
        self.assertEqual(self.links(), [("alpha", "gamma", "build-lane-1")])

    def test_home_is_the_linked_worktree_then_main_then_clone_then_first_seen(self):
        for kinds, home in ((("clone", "linked"), "beta"), (("clone", "main"), "beta"), (("main", "linked"), "beta"),
                            (("clone", "clone"), "alpha"), (("linked", "linked"), "alpha"), (("linked", "main"), "alpha")):
            with self.subTest(kinds=kinds):
                self.hub = self.open_store(self.temp / "-".join(kinds) / "hub.sqlite")
                self.report("alpha", self.tree(kind=kinds[0]))
                self.report("beta", self.tree(kind=kinds[1]))
                self.report("gamma", self.tree(kind="clone", active=True))
                self.assertEqual(self.links(), [(home, "gamma", "build-lane-1")])

    def test_home_is_fixed_by_the_first_link(self):
        self.report("alpha", self.tree(kind="clone", active=True))
        self.report("beta", self.tree(kind="linked"))
        self.report("gamma", self.copy())
        self.report("beta", self.tree("main", WORK, "new", kind="main"), trunk=(WORK,))
        self.assertEqual(self.links(), [("alpha", "alpha", "build-lane-1"), ("alpha", "gamma", "review-lane-1"),
                                        ("gamma", "beta", "merge-lane-1")])

    def test_a_home_with_no_report_just_now_stays_the_home(self):
        self.report("alpha", self.tree())
        for silence in ("nothing", "epoch", "older"):
            with self.subTest(silence):
                self.hub = self.open_store(self.temp / silence / "hub.sqlite")
                self.report("alpha", self.tree())
                if silence == "nothing":
                    self.report("alpha")
                else:
                    header = dict(self.header(epoch="b" * 32, last=1), host_id="alpha")
                    self.hub.ingest("alpha", header, [], 1, 100)
                self.report("beta", self.tree(kind="clone", active=True, code=MORE))
                self.assertEqual(self.links(), [])
                self.report("alpha", self.tree(), epoch="a" * 32 if silence == "nothing" else "b" * 32)
                self.assertEqual(self.links(), [("alpha", "beta", "build-lane-1")])

    def test_a_silent_home_is_waited_for_an_hour_at_most(self):
        self.report("alpha", self.tree())
        self.report("alpha", now=101)
        self.report("beta", self.tree(active=True, kind="clone"), now=200)
        self.report("beta", self.tree(active=False, kind="clone"), now=200 + 3599)
        self.report("beta", self.tree(active=True, kind="clone"), now=200 + 3599)
        self.assertEqual(self.links(now=200 + 3600), [])
        self.report("beta", self.tree(active=False, kind="clone"), now=200 + 3600)
        self.report("beta", self.tree(active=True, kind="clone"), now=200 + 3600)
        self.assertEqual(self.links(now=200 + 3600), [("beta", "beta", "build-lane-1")])

    def test_a_home_that_speaks_again_starts_the_wait_afresh(self):
        self.report("alpha", self.tree())
        self.report("alpha", now=101)
        self.report("beta", self.tree(active=True, kind="clone", code=None), now=200)
        self.report("alpha", self.tree(), now=3000)
        self.report("alpha", now=3001)
        self.report("beta", self.tree(active=True, kind="clone"), now=3002)
        self.report("beta", self.tree(active=True, kind="clone", code=MORE), now=4000)
        self.assertEqual([x[2] for x in self.links(now=4000)][1:], [])

    def test_a_home_that_reports_but_gave_the_job_up_is_chosen_again(self):
        self.report("alpha", self.tree())
        self.report("alpha", self.tree("main", BASE, "new", kind="main"))
        self.report("beta", self.tree(active=True))
        self.assertEqual(self.links(), [("beta", "beta", "build-lane-1")])

    def test_unknown_at_home_waits_instead_of_believing_a_builder(self):
        self.report("alpha", self.tree(code=None, work=None))
        self.report("beta", self.tree(kind="clone", active=True, code=BASE, work="new"))
        self.assertEqual(self.links(), [])
        self.report("alpha", self.tree())
        self.assertEqual(self.links(), [("alpha", "beta", "build-lane-1")])

    def test_one_build_across_restarts_and_repeats(self):
        for now in range(100, 104):
            self.report("alpha", self.tree(active=bool(now % 2)), now=now)
            self.hub = self.open_store()
        self.assertEqual(len(self.links(now=103)), 1)


class ReviewTests(ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def review(self, *copies, home=None, builder=None, **kwargs):
        self.report("alpha", home or self.tree(active=True))
        if builder:
            self.report("beta", builder)
        self.report("gamma", *copies, **kwargs)
        return [x for x in self.links() if x[2].startswith("review")]

    def test_an_active_detached_copy_of_the_same_change_is_a_review(self):
        for kind in ("linked", "main", "clone"):
            with self.subTest(kind):
                self.hub = self.open_store(self.temp / kind / "hub.sqlite")
                self.assertEqual(self.review(self.copy(kind=kind)), [("alpha", "gamma", "review-lane-1")])

    def test_anything_less_is_not_a_review(self):
        for name, copy in (("idle", self.copy(active=False)), ("another-change", self.copy(MORE)),
                           ("unknown", self.copy(None)), ("gone", self.copy(missing=True)),
                           ("on-a-branch", self.tree("other", WORK, active=False))):
            with self.subTest(name):
                self.hub = self.open_store(self.temp / name / "hub.sqlite")
                self.assertEqual(self.review(copy), [])

    def test_no_review_without_a_build(self):
        self.assertEqual(self.review(self.copy(), home=self.tree()), [])

    def test_no_review_of_a_lane_with_nothing_of_its_own(self):
        self.assertEqual(self.review(self.copy(BASE, work="new"), home=self.tree(code=BASE, work="new", active=True)), [])

    def test_a_copy_of_what_the_builder_committed_counts_too(self):
        builder = self.tree(code=MORE, kind="clone", active=True)
        self.assertEqual(self.review(self.copy(MORE), builder=builder), [("beta", "gamma", "review-lane-1")])

    def test_an_idle_builders_code_or_one_not_ahead_does_not_count(self):
        for name, builder in (("idle", self.tree(code=MORE, kind="clone")),
                              ("in", self.tree(code=MORE, kind="clone", active=True, work="in"))):
            with self.subTest(name):
                self.hub = self.open_store(self.temp / name / "hub.sqlite")
                self.assertEqual(self.review(self.copy(MORE), builder=builder), [])

    def test_a_change_two_jobs_share_is_not_guessed(self):
        home = [self.tree("mn/one", active=True), self.tree("mn/two", active=True)]
        self.report("alpha", *home)
        self.report("alpha", *home[::-1])
        self.report("gamma", self.copy())
        self.assertEqual(sorted(x[2] for x in self.links()), ["build-one", "build-two"])

    def test_a_job_unknown_just_now_still_counts_as_sharing_its_change(self):
        self.report("alpha", self.tree("mn/one", active=True), self.tree("mn/two", active=True))
        self.report("alpha", self.tree("mn/one", active=True), self.tree("mn/two", None, None, active=True))
        self.report("gamma", self.copy())
        self.assertEqual([x[2] for x in self.links()], ["build-one", "build-two"])

    def test_an_unbuilt_or_merged_job_at_the_same_change_does_not_block_it(self):
        self.report("alpha", self.tree("mn/one", active=True), self.tree("mn/two"))
        self.report("gamma", self.copy())
        self.assertEqual([x[2] for x in self.links()], ["build-one", "review-one"])

    def test_the_latest_copy_wins_and_only_one_review_is_drawn(self):
        self.report("beta", self.copy())
        self.report("gamma", self.copy())
        self.report("alpha", self.tree(active=True))
        self.assertEqual(self.links()[1:], [("alpha", "gamma", "review-lane-1")])
        self.report("delta", self.copy())
        self.assertEqual(len(self.links()), 2)


class MergeTests(ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_no_merge_without_a_build(self):
        self.report("alpha", self.tree())
        self.report("alpha", self.tree(work="in"), trunk=(WORK,))
        self.assertEqual(self.links(), [])

    def test_no_merge_of_work_that_was_never_ahead(self):
        self.report("alpha", self.tree(code=BASE, work="new", active=True))
        self.report("alpha", self.tree(code=BASE, work="in", active=True), trunk=(DOCS, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1"])

    def test_the_home_is_the_merge_machine_when_it_has_it_else_the_first_that_does(self):
        for homes, expected in ((("alpha", "gamma"), "alpha"), (("gamma", "beta"), "beta")):
            with self.subTest(homes):
                self.hub = self.open_store(self.temp / homes[0] / "hub.sqlite")
                main = lambda: self.tree("main", WORK, "new", kind="main")
                for host in ("beta", "gamma", "alpha"):
                    self.report(host, *([self.tree(active=True)] if host == "alpha" else [self.tree("main", BASE, "new")]))
                with patch.object(self.hub, "_infer_handoffs"):
                    for host in ("beta", "gamma", "alpha"):
                        if host in homes:
                            self.report(host, self.tree(work="in") if host == "alpha" else main(), trunk=(WORK,))
                self.report("delta", main(), trunk=(WORK,))
                self.assertEqual(self.links()[1:], [("alpha", expected, "merge-lane-1")])

    def test_an_earlier_version_reaching_the_trunk_is_not_the_merge(self):
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(code=MORE, active=True), trunk=(BASE,))
        self.report("alpha", self.tree(code=MORE, active=True), trunk=(WORK, BASE))
        self.assertEqual(len(self.links()), 1)
        self.report("alpha", self.tree(code=MORE, work="in"), trunk=(MORE, WORK, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1", "merge-lane-1"])

    def test_a_restarted_collector_that_knows_nothing_yet_changes_nothing(self):
        self.report("alpha", self.tree())
        self.report("beta", self.tree(code=MORE, kind="clone", active=True))
        self.report("alpha", self.tree(code=None, work=None), trunk=None)
        self.report("alpha", self.tree("main", MORE, "new", kind="main"), trunk=(MORE, BASE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1"], "the builder's old base is not the job")
        self.report("alpha", self.tree("main", WORK, "new", kind="main"), trunk=(WORK, MORE))
        self.assertEqual([x[2] for x in self.links()], ["build-lane-1", "merge-lane-1"])

    def test_a_new_collector_epoch_keeps_the_chain(self):
        self.report("alpha", self.tree(active=True))
        header = dict(self.header(epoch="b" * 32, last=1), host_id="alpha")
        self.hub.ingest("alpha", header, [], 1, 100)
        self.report("beta", self.tree("main", WORK, "new", kind="main"), trunk=(WORK,))
        self.assertEqual(self.links()[1:], [("alpha", "beta", "merge-lane-1")])


class BoundTests(ChainCase):
    def setUp(self):
        base.StoreTests.setUp(self)
        self.hub = self.open_store()

    def test_an_older_collector_draws_nothing_and_breaks_nothing(self):
        value = {"repos": [self.project(self.tree(active=True))]}
        for item, keys in ((value["repos"][0], ("project", "main_codes")),
                           (value["repos"][0]["worktrees"][0], ("code", "work", "active"))):
            for key in keys:
                del item[key]
        self.send("alpha", value)
        self.send("alpha", {"procs": [{"tool": "codex", "wt": value["repos"][0]["worktrees"][0]["id"]}]}, kind="host.sample")
        self.report("beta", self.tree(active=True))
        self.assertEqual(self.links(), [("beta", "beta", "build-lane-1")])

    def test_a_project_git_cannot_identify_matches_only_itself(self):
        self.report("alpha", self.tree(active=True), project=None)
        self.report("beta", self.copy(), project=None)
        self.report("beta", self.tree("main", WORK, "new", kind="main"), project=None, trunk=(WORK,))
        self.assertEqual(self.links(), [("alpha", "alpha", "build-lane-1")])
        self.report("alpha", self.tree(work="in"), project=None, trunk=(WORK,))
        self.assertEqual(self.links()[1:], [("alpha", "alpha", "merge-lane-1")])

    def test_two_unidentified_projects_on_one_machine_stay_apart(self):
        self.send("alpha", {"repos": [self.project(self.tree("mn/x", active=True, name="one"), project=None, repo="one"),
                                      self.project(self.tree("mn/x", active=True, name="two"), project=None, repo="two")]})
        self.assertEqual(self.links(), [("alpha", "alpha", "build-x")] * 2)

    def test_the_same_report_again_does_no_work_and_a_sample_never_does(self):
        self.report("alpha", self.tree(active=True))
        with patch.object(self.hub, "_infer_handoffs", wraps=self.hub._infer_handoffs) as infer:
            self.report("alpha", self.tree(active=True))
            self.send("alpha", {"procs": [{"tool": "codex", "wt": "a" * 12}]}, kind="host.sample")
            self.assertEqual(infer.call_count, 0)
            self.report("alpha", self.tree(active=False))
            self.assertEqual(infer.call_count, 1)

    def test_at_most_200_lanes_least_recently_seen_first(self):
        trees = [self.tree("mn/l%03d" % n) for n in range(200)]
        self.report("alpha", *trees)
        self.assertEqual(len(self.lanes()), 200)
        self.report("beta", self.tree("mn/l000"), now=101)
        self.report("gamma", self.tree("mn/new"), now=102)
        lanes = self.lanes()
        self.assertEqual(len(lanes), 200)
        self.assertTrue({"mn/l000", "mn/new"} <= lanes)
        self.hub = self.open_store()
        self.assertEqual(self.lanes(), lanes)

    def test_old_jobs_left_lying_do_not_keep_out_a_new_one(self):
        trees = [self.tree("mn/l%03d" % n, "%010x" % n, active=True) for n in range(200)]
        self.report("alpha", *trees)
        self.report("alpha", *[dict(tree, active=False) for tree in trees], now=101)
        self.report("beta", self.tree("mn/new", active=True), now=102)
        self.assertEqual(self.links(now=102)[-1], ("beta", "beta", "build-new"))

    def test_jobs_in_progress_are_kept_before_idle_ones(self):
        self.report("alpha", self.tree("mn/busy", active=True))
        self.report("beta", *[self.tree("mn/l%03d" % n) for n in range(200)], now=101)
        self.report("gamma", self.tree("mn/new"), now=102)
        self.assertIn("mn/busy", self.lanes())
        self.report("alpha", self.tree("mn/busy", work="in"), trunk=(WORK,), now=103)
        self.report("gamma", self.tree("mn/new2"), now=104)
        self.assertEqual([x[2] for x in self.links(now=104)], ["build-busy", "merge-busy"])

    def test_an_evicted_lane_is_not_drawn_again_and_again(self):
        self.report("alpha", *[self.tree("mn/l%03d" % n, active=True) for n in range(200)])
        self.report("beta", self.tree("mn/new", MORE, active=True), now=101)
        for now in range(102, 106):
            self.report("beta", self.tree("mn/new", MORE, active=bool(now % 2)), now=now)
        self.assertEqual(sum(e["kind"] == "handoff" for e in self.hub.events_since(0, 1000)), 201)

    def test_a_lane_in_no_report_for_a_day_is_dropped_and_not_before(self):
        self.report("alpha", self.tree(), now=100)
        self.report("beta", self.tree("mn/other"), now=100 + DAY - 0.001)
        self.assertEqual(self.lanes(), {"mn/lane-1", "mn/other"})
        self.report("beta", self.tree("mn/other", MORE), now=100 + DAY)
        self.assertEqual(self.lanes(), {"mn/other"})

    def test_a_merged_lane_still_reported_is_kept_and_one_no_longer_reported_goes(self):
        self.report("alpha", self.tree(active=True))
        self.report("alpha", self.tree(work="in"), trunk=(WORK,))
        for day in range(1, 4):
            self.report("alpha", self.tree(work="in"), trunk=(WORK,), now=100 + day * DAY - day)
        self.assertEqual(self.lanes(), {"mn/lane-1"})
        gone = 100 + 3 * DAY - 3
        self.report("alpha", self.tree("main", WORK, "new", kind="main"), trunk=(WORK,), now=gone + 7 * DAY - 1)
        self.assertEqual(self.lanes(), {"mn/lane-1"})
        self.report("alpha", self.tree("main", MORE, "new", kind="main"), trunk=(WORK,), now=gone + 7 * DAY)
        self.assertEqual(self.lanes(), set())

    def test_a_repeated_report_counts_as_seen(self):
        self.report("alpha", self.tree(), now=100)
        self.report("alpha", self.tree(), now=100 + DAY - 1)
        self.report("beta", self.tree("mn/other"), now=100 + DAY + 5)
        self.assertIn("mn/lane-1", self.lanes())

    def test_housekeeping_drops_lanes_when_nobody_reports(self):
        self.report("alpha", self.tree())
        self.hub.prune(100 + DAY - 0.001)
        self.assertEqual(len(self.lanes()), 1)
        self.hub.prune(100 + DAY)
        self.assertEqual(self.lanes(), set())

    def test_a_machine_silent_for_a_day_is_not_evidence(self):
        self.report("gamma", self.copy(), now=100)
        self.report("alpha", self.tree(active=True), now=100 + DAY)
        self.assertEqual(self.links(now=100 + DAY), [("alpha", "alpha", "build-lane-1")])

    def test_a_fault_in_the_chains_never_stops_a_machines_reports(self):
        self.report("alpha", self.tree(active=True))
        before = self.states()
        def broken(real):
            def step(*args):
                real(*args)
                raise KeyError("invented")
            return step
        with patch.object(self.hub, "_infer_handoffs", broken(self.hub._infer_handoffs)), \
                patch.object(self.hub, "_expire_inferred_chains", broken(self.hub._expire_inferred_chains)), \
                patch("sys.stderr") as err:
            self.report("alpha", self.tree("mn/other", active=True), now=101)
        self.assertEqual((self.states(), len(self.links())), (before, 1), "nothing half done is kept")
        self.assertIn("KeyError", str(err.mock_calls))
        self.assertNotIn("invented", str(err.mock_calls))
        with self.hub.db:
            self.hub.db.execute("UPDATE meta SET value='not json' WHERE key='inferred_chains_2'")
        with patch("sys.stderr"):
            self.report("alpha", self.tree("mn/after", active=True), now=101)
            self.hub.prune(102)
        self.report("alpha", self.tree("mn/after"), now=103)
        self.assertIn("mn/after", self.lanes(), "unreadable state is started afresh")

    def test_the_old_state_is_removed(self):
        with self.hub.db:
            self.hub.db.execute("INSERT INTO meta (key, value) VALUES ('inferred_chains', '{}')")
        self.hub = self.open_store()
        self.assertIsNone(self.hub.db.execute("SELECT 1 FROM meta WHERE key='inferred_chains'").fetchone())

    def test_saved_state_is_written_only_when_it_changes(self):
        self.report("alpha", self.tree(active=True))
        writes = []
        self.hub.db.set_trace_callback(lambda sql: writes.append(sql) if "inferred_chains_2" in sql and "INSERT" in sql else None)
        self.send("alpha", {}, kind="heartbeat", now=100)
        self.hub.db.set_trace_callback(None)
        self.assertEqual(writes, [])


if __name__ == "__main__":
    unittest.main()
