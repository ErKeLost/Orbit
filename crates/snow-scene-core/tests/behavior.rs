//! 行为测试：把「雪应该怎么表现」逐条钉死。
//!
//! 每个测试都只通过公开接口观察模拟（面积、计数、状态机），不依赖渲染。

use snow_scene_core::config::{Config, Intensity};
use snow_scene_core::geom::Rect;
use snow_scene_core::scenario::{catalog, WindowScript, BG};
use snow_scene_core::surface::{SurfaceKind, COL_W};
use snow_scene_core::world::{PlowState, SantaState, Simulation, WindowDef};

const W: f32 = 1512.0;
const H: f32 = 982.0;
const GROUND_Y: f32 = 914.0;

/// 测试用配置：不预热、不自动出车（需要自动行为的测试自己打开）。
fn config(level: Intensity) -> Config {
    let mut cfg = Config::for_intensity(level);
    cfg.prewarm_secs = 0.0;
    cfg.auto_plow = false;
    cfg
}

fn sim(cfg: Config, seed: u64) -> Simulation {
    Simulation::new(W, H, GROUND_Y, cfg, seed)
}

fn run(sim: &mut Simulation, secs: f32) {
    let steps = (secs * 60.0).round() as usize;
    for _ in 0..steps {
        sim.step(1.0 / 60.0);
    }
}

fn hero_rect() -> Rect {
    Rect::new(360.0, 210.0, 800.0, 520.0)
}

fn win(id: u64, rect: Rect, z: u32) -> WindowDef {
    WindowDef::new(id, rect, z)
}

#[test]
fn same_seed_and_inputs_give_identical_state() {
    let sc = catalog()
        .into_iter()
        .find(|s| s.name == "11_drag_shed")
        .expect("scenario");
    let mut a = sc.clone();
    a.prewarm = Some(20.0);
    a.until = 31.0;
    let b = a.clone();
    let ha = a.run(0.25, BG).sim.state_hash();
    let hb = b.run(0.25, BG).sim.state_hash();
    assert_eq!(ha, hb);
    let mut c = a.clone();
    c.seed += 1;
    assert_ne!(c.run(0.25, BG).sim.state_hash(), ha);
}

#[test]
fn ground_snow_grows_over_time_and_melts_back_when_snow_stops() {
    let mut s = sim(config(Intensity::Normal), 1);
    let mut last = 0.0;
    for _ in 0..6 {
        run(&mut s, 20.0);
        let area = s.ground_area();
        assert!(
            area >= last - 1.0,
            "ground area shrank while snowing: {last} -> {area}"
        );
        last = area;
    }
    assert!(
        s.surface(0).unwrap().mean_depth() > 8.0,
        "mean depth after 120 s: {}",
        s.surface(0).unwrap().mean_depth()
    );
    // 停雪（密度归零）后只剩融化：面积必须单调下降到保底厚度附近。
    s.set_density_scale(0.0);
    let before = s.ground_area();
    run(&mut s, 600.0);
    let after = s.ground_area();
    assert!(after < before * 0.85, "{before} -> {after}");
    assert!(after > 0.0);
}

#[test]
fn heavier_intensity_means_more_snow() {
    let mut areas = Vec::new();
    for level in Intensity::ALL {
        let mut s = sim(config(level), 2);
        run(&mut s, 60.0);
        areas.push(s.ground_area());
    }
    for pair in areas.windows(2) {
        assert!(pair[1] > pair[0] * 1.3, "{areas:?}");
    }
}

#[test]
fn window_caps_grow_within_capacity() {
    let mut s = sim(config(Intensity::Normal), 3);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    run(&mut s, 20.0);
    let early = s.window_area();
    run(&mut s, 60.0);
    let late = s.window_area();
    assert!(early > 0.0 && late > early, "{early} -> {late}");
    let cap = s.surface(7).expect("window surface");
    assert_eq!(cap.kind, SurfaceKind::Window);
    for i in 0..cap.cols() {
        assert!(cap.h[i] >= 0.0 && cap.h[i].is_finite());
        assert!(
            cap.h[i] <= cap.depth * 1.25,
            "column {i} height {} over depth",
            cap.h[i]
        );
    }
    // 两端收到接近 0，中间最厚。
    let n = cap.cols();
    assert!(cap.h[2] < cap.depth * 0.4, "left end height {}", cap.h[2]);
    assert!(
        cap.h[n - 3] < cap.depth * 0.4,
        "right end height {}",
        cap.h[n - 3]
    );
    assert!(cap.peak() > cap.depth * 0.5, "peak {}", cap.peak());
}

#[test]
fn too_small_or_transparent_windows_are_ignored() {
    let mut s = sim(config(Intensity::Normal), 4);
    let mut faint = win(8, Rect::new(100.0, 100.0, 400.0, 300.0), 0);
    faint.alpha = 0.1;
    s.update_windows(&[win(9, Rect::new(100.0, 500.0, 80.0, 300.0), 0), faint]);
    assert!(s.surface(8).is_none());
    assert!(s.surface(9).is_none());
}

#[test]
fn closing_a_window_avalanches_its_cap_onto_the_ground() {
    let mut s = sim(config(Intensity::Normal), 5);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    run(&mut s, 80.0);
    let cap_before = s.window_area();
    assert!(cap_before > 500.0, "cap {cap_before}");
    let ground_before = s.ground_area();
    s.update_windows(&[]);
    assert!(s.surface(7).is_none(), "closed window should be removed");
    assert_eq!(s.stats.avalanches, 1);
    assert!(
        s.grains.len() > 10,
        "grains after avalanche: {}",
        s.grains.len()
    );
    assert_eq!(s.window_area(), 0.0);
    // 雪块落下来之后，地面得到其中大部分。
    run(&mut s, 4.0);
    let gained = s.ground_area() - ground_before + s.stats.lost_area;
    assert!(
        gained > cap_before * 0.6,
        "ground gained {gained} of cap {cap_before}"
    );
}

#[test]
fn slow_drag_carries_the_cap_fast_drag_sheds_it() {
    let rect = hero_rect();
    let mut slow = sim(config(Intensity::Normal), 6);
    let mut fast = sim(config(Intensity::Normal), 6);
    // 预热期间窗口列表照常刷新，和真机宿主一致（否则第一次更新会被当作「停更过的跳变」）。
    for k in 0..3600 {
        if k % 10 == 0 {
            slow.update_windows(&[win(7, rect, 0)]);
            fast.update_windows(&[win(7, rect, 0)]);
        }
        slow.step(1.0 / 60.0);
        fast.step(1.0 / 60.0);
    }
    let (a0, b0) = (slow.window_area(), fast.window_area());
    assert!((a0 - b0).abs() < 1.0);
    // 同样移动 300pt：慢速用 3 秒，快速用 0.2 秒。
    let mut x = rect.x;
    for _ in 0..180 {
        x += 300.0 / 180.0;
        slow.update_windows(&[win(7, Rect::new(x, rect.y, rect.w, rect.h), 0)]);
        slow.step(1.0 / 60.0);
    }
    for k in 1..=12 {
        fast.update_windows(&[win(
            7,
            Rect::new(rect.x + 300.0 * k as f32 / 12.0, rect.y, rect.w, rect.h),
            0,
        )]);
        fast.step(1.0 / 60.0);
    }
    run(&mut slow, 1.0);
    run(&mut fast, 1.0);
    let (a1, b1) = (slow.window_area(), fast.window_area());
    assert!(a1 > a0 * 0.85, "slow drag kept {a1} of {a0}");
    assert!(b1 < b0 * 0.75, "fast drag kept {b1} of {b0}");
    assert!(
        fast.stats.shed_area > b0 * 0.2,
        "shed {}",
        fast.stats.shed_area
    );
}

#[test]
fn resizing_keeps_snow_where_it_was_on_screen() {
    let mut s = sim(config(Intensity::Normal), 7);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    run(&mut s, 60.0);
    let before = s.window_area();
    // 纯移动 100pt：雪跟着窗口走，面积不变。
    s.update_windows(&[win(7, Rect::new(460.0, 210.0, 800.0, 520.0), 0)]);
    let moved = s.window_area();
    assert!(
        (moved - before).abs() < before * 0.03 + 1.0,
        "move: {before} -> {moved}"
    );
    // 右边缘向右拖宽 300pt：左边缘不动，原有雪原样保留。
    s.update_windows(&[win(7, Rect::new(360.0, 210.0, 1100.0, 520.0), 0)]);
    let after = s.window_area();
    assert!(
        (after - before).abs() < before * 0.08 + 2.0,
        "{before} -> {after}"
    );
    // 左边缘右移 100pt、右边缘不动：其余的雪在屏幕上原地不动；被裁掉的那 100pt 窗沿上的雪掉下去。
    let right = 360.0 + 1100.0;
    let strip: f32 = {
        let g = s.surface(7).unwrap();
        (0..g.cols())
            .filter(|i| g.col_center(*i) < 460.0)
            .map(|i| g.h[i] * COL_W)
            .sum()
    };
    let peak_of = |s: &Simulation| {
        let g = s.surface(7).unwrap();
        let mut best = (0usize, 0.0f32);
        for i in 0..g.cols() {
            if g.h[i] > best.1 {
                best = (i, g.h[i]);
            }
        }
        g.col_center(best.0)
    };
    let peak_before = peak_of(&s);
    s.update_windows(&[win(7, Rect::new(460.0, 210.0, right - 460.0, 520.0), 0)]);
    let dragged = s.window_area();
    assert!(strip > after * 0.04, "strip snow {strip} of {after}");
    assert!(
        (after - dragged - strip).abs() < strip * 0.35 + 2.0,
        "lost {} but strip held {strip}",
        after - dragged
    );
    let peak_after = peak_of(&s);
    assert!(
        (peak_after - peak_before).abs() < COL_W,
        "peak drifted {peak_before} -> {peak_after}"
    );
}

#[test]
fn teleporting_a_window_moves_its_cap_instead_of_shedding() {
    let mut s = sim(config(Intensity::Normal), 8);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    run(&mut s, 60.0);
    let before = s.window_area();
    // 最大化：一步跳到位。
    s.update_windows(&[win(7, Rect::new(0.0, 30.0, W, H - 30.0), 0)]);
    run(&mut s, 2.0);
    assert!(
        s.window_area() > before * 0.6,
        "{} -> {}",
        before,
        s.window_area()
    );
    assert!(
        s.stats.shed_area < before * 0.1,
        "teleport shed {}",
        s.stats.shed_area
    );
}

#[test]
fn plow_clears_the_ground_then_retires() {
    let mut s = sim(config(Intensity::Normal), 9);
    run(&mut s, 120.0);
    let before = s.ground_area();
    assert!(before > 0.0);
    assert!(s.summon_plow(None));
    assert_eq!(s.plow.state, PlowState::Driving);
    let start_x = s.plow.x;
    let mut mid_x = 0.0;
    for _ in 0..60 * 12 {
        s.step(1.0 / 60.0);
        if s.plow.state == PlowState::Driving && s.plow.x > 120.0 && s.plow.x < W - 400.0 {
            mid_x = s.plow.x;
            break;
        }
    }
    assert!(
        mid_x > 0.0,
        "plow never reached the middle: state {:?}",
        s.plow.state
    );
    assert_ne!(start_x, mid_x);
    // 铲刃身后（与行进方向相反的一侧）只剩薄薄一层残雪。
    let g = s.surface(0).unwrap();
    let behind = if s.plow.dir > 0.0 {
        mid_x - 60.0
    } else {
        mid_x + 60.0
    };
    let col = g.col_of(behind).expect("behind the blade");
    assert!(g.h[col] <= 0.6, "residue {}", g.h[col]);
    assert!(
        s.stats.plowed_area > 100.0,
        "plowed {}",
        s.stats.plowed_area
    );
    run(&mut s, 20.0);
    assert_eq!(
        s.plow.state,
        PlowState::Hidden,
        "plow should leave the screen"
    );
    assert!(s.plow.cooldown_until > s.t);
    assert!(
        s.ground_area() < before,
        "ground should be lighter after plowing"
    );
}

#[test]
fn plow_on_a_roof_falls_off_at_the_edge() {
    let mut s = sim(config(Intensity::Normal), 10);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    run(&mut s, 60.0);
    assert!(s.summon_plow(Some(7)));
    let mut saw_falling = false;
    let mut saw_off_roof_driving = false;
    let (x0, x1) = (hero_rect().x - 4.0, hero_rect().right() + 4.0);
    for _ in 0..60 * 15 {
        s.step(1.0 / 60.0);
        match s.plow.state {
            PlowState::Driving => {
                // 在屋顶上行驶时车轮必须贴着屋顶基准线。
                assert!(
                    (s.plow.y - hero_rect().y).abs() < 3.0,
                    "plow y {} vs roof {}",
                    s.plow.y,
                    hero_rect().y
                );
                if s.plow.x < x0 || s.plow.x > x1 {
                    saw_off_roof_driving = true;
                }
            }
            PlowState::Falling => saw_falling = true,
            PlowState::Hidden => {}
        }
    }
    assert!(saw_falling, "plow should fall off the roof edge");
    assert!(
        !saw_off_roof_driving,
        "plow must not keep driving in mid-air past the roof edge"
    );
    assert_eq!(s.plow.state, PlowState::Hidden);
}

#[test]
fn summoning_twice_while_driving_is_rejected() {
    let mut s = sim(config(Intensity::Normal), 11);
    assert!(s.summon_plow(None));
    assert!(!s.summon_plow(None));
}

#[test]
fn santa_walks_flees_falls_and_leaves_boots() {
    let sc = catalog()
        .into_iter()
        .find(|s| s.name == "09_santa_dive")
        .expect("scenario");
    let mut sc = sc.clone();
    sc.prewarm = Some(60.0);
    sc.until = 30.0;
    let mut states: Vec<SantaState> = Vec::new();
    let mut max_y_after_fall = f32::MIN;
    let mut fell = false;
    let mut trace = |sim: &Simulation| {
        let st = sim.santa.state;
        if states.last() != Some(&st) {
            states.push(st);
        }
        if st == SantaState::Fall {
            fell = true;
        }
        if fell {
            max_y_after_fall = max_y_after_fall.max(sim.santa.y);
        }
    };
    let out = sc.run_with(0.25, BG, Some(&mut trace));
    assert_eq!(states.first(), Some(&SantaState::Hidden));
    assert!(states.contains(&SantaState::Walk), "{states:?}");
    assert!(states.contains(&SantaState::Flee), "{states:?}");
    assert!(states.contains(&SantaState::Fall), "{states:?}");
    assert!(states.contains(&SantaState::Boots), "{states:?}");
    assert_eq!(out.sim.stats.santa_landings, 1);
    // 落点在屋顶下方（y 更大），而且在屏幕范围之内。
    assert!(
        max_y_after_fall > hero_rect().y + 100.0,
        "santa barely fell: {max_y_after_fall}"
    );
    assert!(
        max_y_after_fall <= GROUND_Y + 1.0,
        "santa fell through the ground: {max_y_after_fall}"
    );
    // 逃窜方向远离铲车。
    let sim = &out.sim;
    assert!(
        sim.santa.surface.is_none(),
        "santa should be hidden at the end: {:?}",
        sim.santa
    );
}

#[test]
fn summon_santa_needs_a_snowy_roof() {
    let mut s = sim(config(Intensity::Normal), 12);
    assert!(!s.summon_santa(), "no windows at all");
    s.update_windows(&[win(7, hero_rect(), 0)]);
    assert!(!s.summon_santa(), "roof is still bare");
    run(&mut s, 30.0);
    assert!(s.summon_santa());
    assert_eq!(s.santa.state, SantaState::Walk);
    assert!(!s.summon_santa(), "already out");
}

#[test]
fn disappearing_roof_drops_santa() {
    let mut s = sim(config(Intensity::Normal), 13);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    run(&mut s, 30.0);
    assert!(s.summon_santa());
    s.update_windows(&[]);
    s.step(1.0 / 60.0);
    assert_eq!(s.santa.state, SantaState::Fall);
    run(&mut s, 6.0);
    assert_eq!(s.santa.state, SantaState::Hidden);
}

#[test]
fn cursor_carves_a_trench_that_holds_then_heals() {
    let mut s = sim(config(Intensity::Normal), 14);
    run(&mut s, 120.0);
    let g = s.surface(0).unwrap();
    let (xc, yc) = (600.0, GROUND_Y - g.mean_depth());
    let before: Vec<f32> = (288..312).map(|i| g.h[i]).collect();
    s.place_cursor(xc - 60.0, yc);
    for k in 1..=24 {
        s.set_cursor(xc - 60.0 + 120.0 * k as f32 / 24.0, yc);
        s.step(1.0 / 60.0);
    }
    s.set_cursor_enabled(false);
    let g = s.surface(0).unwrap();
    let after: Vec<f32> = (288..312).map(|i| g.h[i]).collect();
    let cut = before
        .iter()
        .zip(&after)
        .filter(|(b, a)| **a + 2.0 < **b)
        .count();
    assert!(
        cut >= 8,
        "only {cut} columns were carved: {before:?} -> {after:?}"
    );
    assert!(s.stats.carved_area > 100.0);
    // 沟会保留一会儿……
    run(&mut s, 1.0);
    let held: Vec<f32> = (288..312).map(|i| s.surface(0).unwrap().h[i]).collect();
    let still_cut = before
        .iter()
        .zip(&held)
        .filter(|(b, a)| **a + 1.0 < **b)
        .count();
    assert!(still_cut >= 6, "trench collapsed too fast: {still_cut}");
    // ……然后被两侧的雪填平。
    // 之后被两侧的雪和新雪填平：沟底的平均厚度回到接近划开之前的水平。
    let mean = |sim: &Simulation| {
        let g = sim.surface(0).unwrap();
        (288..312).map(|i| g.h[i]).sum::<f32>() / 24.0
    };
    let (m_before, m_fresh) = (before.iter().sum::<f32>() / before.len() as f32, mean(&s));
    assert!(
        m_fresh < m_before - 2.0,
        "trench too shallow: {m_before} -> {m_fresh}"
    );
    run(&mut s, 30.0);
    let m_30 = mean(&s);
    let recovered_30 = (m_30 - m_fresh) / (m_before - m_fresh);
    assert!(
        recovered_30 > 0.3,
        "trench barely healed in 30 s: {m_before} -> {m_fresh} -> {m_30}"
    );
    run(&mut s, 60.0);
    let m_90 = mean(&s);
    let recovered_90 = (m_90 - m_fresh) / (m_before - m_fresh);
    assert!(
        recovered_90 > 0.7,
        "trench never healed in 90 s: {m_before} -> {m_fresh} -> {m_90}"
    );
}

#[test]
fn cursor_moves_snow_aside_instead_of_deleting_it() {
    let mut s = sim(config(Intensity::Normal), 15);
    run(&mut s, 120.0);
    let before = s.ground_area();
    let (l0, m0) = (s.stats.landed_area, s.stats.melted_area);
    let d = s.surface(0).unwrap().mean_depth();
    s.place_cursor(400.0, GROUND_Y - d);
    for k in 1..=12 {
        s.set_cursor(400.0 + 200.0 * k as f32 / 12.0, GROUND_Y - d);
        s.step(1.0 / 60.0);
    }
    s.set_cursor_enabled(false);
    run(&mut s, 2.0);
    let after = s.ground_area();
    let carved = s.stats.carved_area;
    assert!(carved > 50.0);
    // 划开的雪被推到两侧或扬起后落回，损失的只是真正飞出屏幕的那一点。
    let lost = before + (s.stats.landed_area - l0) - (s.stats.melted_area - m0) - after;
    assert!(
        lost < carved * 0.5 + 40.0,
        "lost {lost} pt² while carving {carved} pt²"
    );
}

#[test]
fn a_stationary_cursor_does_nothing() {
    let mut s = sim(config(Intensity::Normal), 16);
    run(&mut s, 60.0);
    let before = s.ground_area();
    let d = s.surface(0).unwrap().mean_depth();
    s.place_cursor(500.0, GROUND_Y - d);
    run(&mut s, 3.0);
    assert_eq!(s.stats.carved_area, 0.0);
    assert!(s.ground_area() >= before);
}

#[test]
fn focus_window_dims_only_the_flakes_inside_it() {
    let mut s = sim(config(Intensity::Heavy), 17);
    let rect = Rect::new(400.0, 300.0, 600.0, 400.0);
    s.set_focus(Some(rect));
    run(&mut s, 3.0);
    let mut inside = 0usize;
    let mut outside = 0usize;
    let mut bright_inside = 0usize;
    let mut dim_sum = 0.0f32;
    for f in &s.flakes {
        if rect.contains(f.x, f.y) {
            inside += 1;
            dim_sum += f.dim;
            if f.dim > 0.95 {
                // 只有刚飘进窗口边界的雪花还没来得及变暗。
                bright_inside += 1;
            }
        } else if f.y > 0.0 && f.y < 150.0 {
            // 刚飘进屏幕顶部的雪花从没进过焦点窗口：必须保持原样。
            outside += 1;
            assert!(f.dim > 0.97, "outside dim {}", f.dim);
        }
    }
    assert!(
        inside > 20 && outside > 100,
        "inside {inside} outside {outside}"
    );
    assert!(
        (dim_sum / inside as f32) < 0.75,
        "mean dim inside {dim_sum}/{inside}"
    );
    assert!(
        (bright_inside * 10) < inside,
        "{bright_inside} of {inside} flakes inside are still bright"
    );
}

#[test]
fn switching_intensity_adjusts_the_number_of_flakes() {
    let mut s = sim(config(Intensity::Normal), 18);
    let normal = s.flakes.len();
    s.set_intensity(Intensity::Light);
    run(&mut s, 2.0);
    let light = s.flakes.len();
    s.set_intensity(Intensity::Blizzard);
    run(&mut s, 3.0);
    let blizzard = s.flakes.len();
    assert!(
        light < normal && normal < blizzard,
        "{light} < {normal} < {blizzard}"
    );
}

#[test]
fn columns_hidden_behind_a_front_window_never_collect_snow() {
    let sc = catalog()
        .into_iter()
        .find(|s| s.name == "14_stacked_windows")
        .expect("scenario");
    let mut sc = sc.clone();
    sc.prewarm = Some(40.0);
    sc.until = 60.0;
    let out = sc.run(0.25, BG);
    let back = out.sim.surface(101).expect("back window");
    let front = out.sim.surface(102).expect("front window");
    let (fx0, fx1) = (560.0, 560.0 + 700.0);
    let mut hidden_cols = 0usize;
    for i in 0..back.cols() {
        let x = back.col_center(i);
        if x > fx0 + 4.0 && x < fx1 - 4.0 {
            hidden_cols += 1;
            assert!(!back.vis[i], "column {i} at {x} should be hidden");
            assert!(back.h[i] < 0.05, "hidden column {i} has snow {}", back.h[i]);
        }
    }
    assert!(hidden_cols > 200, "hidden columns {hidden_cols}");
    assert!(
        back.area() > 0.0,
        "the exposed part of the back window should still collect snow"
    );
    assert!(front.area() > 0.0);
}

#[test]
fn chaos_run_stays_finite_and_within_bounds() {
    let mut s = sim(config(Intensity::Blizzard), 19);
    let mut rng = snow_scene_core::rng::Rng::new(99);
    let mut rects = [
        Rect::new(100.0, 100.0, 500.0, 400.0),
        Rect::new(700.0, 300.0, 600.0, 450.0),
        Rect::new(300.0, 600.0, 900.0, 250.0),
    ];
    for step in 0..60 * 90 {
        if step % 6 == 0 {
            let mut defs = Vec::new();
            for (i, r) in rects.iter_mut().enumerate() {
                if rng.chance(0.06) {
                    *r = Rect::new(
                        rng.range(-100.0, 1400.0),
                        rng.range(20.0, 900.0),
                        rng.range(160.0, 1200.0),
                        rng.range(100.0, 800.0),
                    );
                } else if rng.chance(0.3) {
                    r.x += rng.range(-40.0, 40.0);
                    r.y += rng.range(-20.0, 20.0);
                }
                let mut d = win(10 + i as u64, *r, (3 - i) as u32);
                d.hero = i == 0;
                defs.push(d);
            }
            if rng.chance(0.02) {
                defs.truncate(1);
            }
            s.update_windows(&defs);
            if rng.chance(0.01) {
                s.summon_plow(None);
            }
            if rng.chance(0.01) {
                s.summon_santa();
            }
        }
        s.set_cursor(rng.range(0.0, W), rng.range(0.0, H));
        if step == 1800 {
            s.set_intensity(Intensity::Light);
        }
        if step == 3600 {
            s.set_intensity(Intensity::Blizzard);
        }
        s.step(1.0 / 60.0);
    }
    for surface in &s.surfaces {
        for i in 0..surface.cols() {
            assert!(
                surface.h[i].is_finite()
                    && surface.h[i] >= 0.0
                    && surface.h[i] <= surface.depth * 1.3,
                "surface {} col {i}: {}",
                surface.id,
                surface.h[i]
            );
        }
    }
    for f in &s.flakes {
        assert!(f.x.is_finite() && f.y.is_finite() && f.dim.is_finite());
    }
    for g in &s.grains {
        assert!(g.x.is_finite() && g.y.is_finite() && g.area.is_finite() && g.area > 0.0);
    }
    assert!(s.stats.landed_area.is_finite());
}

#[test]
fn prewarm_delivers_a_snowy_scene_on_arrival() {
    let cfg = Config::for_intensity(Intensity::Normal);
    let mut s = Simulation::new(W, H, GROUND_Y, cfg, 20);
    s.update_windows(&[win(7, hero_rect(), 0)]);
    s.prewarm(cfg.prewarm_secs);
    let ground = s.surface(0).unwrap().mean_depth();
    assert!(
        ground > 8.0 && ground < 34.0,
        "prewarmed ground depth {ground}"
    );
    assert!(
        s.window_area() > 800.0,
        "prewarmed caps {}",
        s.window_area()
    );
    assert!(s.flakes.len() >= s.target_flakes() - 24);
    assert!(s.motes.is_empty(), "no leftover spray after prewarm");
    assert_eq!(s.stats.landed, 0, "stats are reset after prewarm");
}

#[test]
fn oversized_steps_are_clamped() {
    let mut cfg = config(Intensity::Normal);
    cfg.prewarm_secs = 0.0;
    let mut a = sim(cfg, 21);
    let mut b = sim(cfg, 21);
    for _ in 0..60 {
        a.step(1.0 / 60.0);
        b.step(5.0);
    }
    // 每次 5 秒的步长被钳到 0.05 秒：b 的时间只前进 3 秒。
    assert!((b.t - 3.0).abs() < 1e-3, "b.t {}", b.t);
    assert!((a.t - 1.0).abs() < 1e-3);
    assert!(b.snow_area() >= a.snow_area());
}

#[test]
fn every_scenario_runs_clean_and_produces_a_frame() {
    for sc in catalog() {
        let mut sc = sc.clone();
        sc.prewarm = Some(20.0);
        let out = sc.run(0.25, BG);
        assert!(!out.canvas.rgba.is_empty());
        let verts = out.sim.build_frame(1.0);
        assert!(verts.len() >= 6, "{} produced no geometry", sc.name);
        assert!(out.sim.snow_area() > 0.0, "{} has no snow", sc.name);
        for v in &verts {
            assert!(
                v.x.is_finite() && v.y.is_finite() && v.a.is_finite(),
                "{} has a non-finite vertex",
                sc.name
            );
        }
    }
}

#[test]
fn column_width_is_two_points_so_heights_read_naturally() {
    assert_eq!(COL_W, 2.0);
    let s = sim(config(Intensity::Normal), 22);
    let g = s.surface(0).unwrap();
    assert_eq!(g.col_of(-1.0), None);
    assert_eq!(g.col_of(0.0), Some(0));
    assert_eq!(g.col_of(3.9), Some(1));
    assert_eq!(g.col_center(0), 1.0);
}

#[test]
fn window_scripts_interpolate_between_keys() {
    let w = WindowScript::moving(
        1,
        vec![
            (0.0, Rect::new(0.0, 0.0, 100.0, 100.0)),
            (10.0, Rect::new(100.0, 0.0, 100.0, 100.0)),
        ],
    );
    assert_eq!(w.rect_at(-1.0), Rect::new(0.0, 0.0, 100.0, 100.0));
    assert_eq!(w.rect_at(5.0), Rect::new(50.0, 0.0, 100.0, 100.0));
    assert_eq!(w.rect_at(99.0), Rect::new(100.0, 0.0, 100.0, 100.0));
}
