#include <windows.h>
#include <DispatcherQueue.h>
#include <windows.ui.composition.interop.h>
#include <node_api.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Numerics.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.Composition.Desktop.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.h>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <set>
#include <string>
#include "gravity.h"

namespace {
using namespace winrt;
using namespace Windows::UI::Composition;
using Windows::Data::Json::JsonArray;
using Windows::Data::Json::JsonObject;
using Windows::UI::Composition::Desktop::DesktopWindowTarget;
using DesktopInterop = ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop;

enum class Kind { Ring, Loader, Head, Gravity, Copied, Checked, CheckedCircle };

struct Appearance {
  Kind kind;
  float width, height, stroke;
  double duration;
  uint32_t color, accent;
  bool top;
  hstring variant;
  bool dark = false;
  bool operator==(const Appearance&) const = default;
};

struct Drawing {
  Appearance appearance;
  Visual visual;
};

Windows::UI::Color unpack(uint32_t rgba) {
  return {uint8_t(rgba), uint8_t(rgba >> 24), uint8_t(rgba >> 16), uint8_t(rgba >> 8)};
}

void addArc(const Compositor& compositor, const ShapeVisual& visual, const Appearance& a,
            uint32_t color, float start, float end, float offset) {
  if (!(color & 255)) return;
  auto geometry = compositor.CreateEllipseGeometry();
  geometry.Center({a.width / 2, a.height / 2});
  if (a.kind == Kind::Loader)
    geometry.Radius({a.width * 9 / 24, a.width * 9 / 24});
  else
    geometry.Radius({(a.width - a.stroke) / 2, (a.height - a.stroke) / 2});
  geometry.TrimStart(start);
  geometry.TrimEnd(end);
  geometry.TrimOffset(offset);
  auto arc = compositor.CreateSpriteShape(geometry);
  arc.StrokeBrush(compositor.CreateColorBrush(unpack(color)));
  arc.StrokeThickness(a.stroke);
  if (a.kind == Kind::Loader) {
    arc.StrokeStartCap(CompositionStrokeCap::Round);
    arc.StrokeEndCap(CompositionStrokeCap::Round);
  }
  visual.Shapes().Append(arc);
}

void repeat(const KeyFrameAnimation& animation, double seconds) {
  animation.Duration(Windows::Foundation::TimeSpan(std::llround(seconds * 10000000)));
  animation.IterationBehavior(AnimationIterationBehavior::Forever);
}

void drawCheck(const Compositor& c, const ShapeVisual& visual, const Appearance& a, float phase) {
  const bool circled = a.kind == Kind::CheckedCircle, copy = a.kind == Kind::Copied;
  const float unit = a.width / 24;
  const auto ink = c.CreateColorBrush(unpack(a.color | 255));
  auto stroke = [&](const CompositionGeometry& geometry) {
    auto shape = c.CreateSpriteShape(geometry);
    shape.StrokeBrush(ink);
    shape.StrokeThickness(a.stroke);
    shape.StrokeStartCap(CompositionStrokeCap::Round);
    shape.StrokeEndCap(CompositionStrokeCap::Round);
    visual.Shapes().Append(shape);
  };
  auto line = [&](float x1, float y1, float x2, float y2) {
    auto geometry = c.CreateLineGeometry();
    geometry.Start({x1 * unit, y1 * unit});
    geometry.End({x2 * unit, y2 * unit});
    stroke(geometry);
  };
  if (circled) {
    auto circle = c.CreateEllipseGeometry();
    circle.Center({12 * unit, 12 * unit});
    circle.Radius({9.25f * unit, 9.25f * unit});
    stroke(circle);
    line(8, 12.2f, 10.8f, 15);
    line(10.8f, 15, 16.2f, 9.5f);
  } else {
    line(3.5f, 12.25f, 9.25f, 18);
    line(9.25f, 18, 20.5f, 6.25f);
  }
  // WAAPI applies ease-out to the whole animation, then interpolates the
  // three keyframes at 0, .6 and 1. Drive both properties with that same clock.
  auto state = visual.Properties();
  state.InsertScalar(L"Progress", 0);
  auto pop = c.CreateExpressionAnimation(
      L"Vector3(1,1,0) * (s.Progress < 0.6 ? Lerp(start, peak, s.Progress / 0.6) : "
      L"Lerp(peak, 1.0, (s.Progress - 0.6) / 0.4)) + Vector3(0,0,1)");
  pop.SetReferenceParameter(L"s", state);
  pop.SetScalarParameter(L"start", copy ? .6f : .5f);
  pop.SetScalarParameter(L"peak", copy ? 1.12f : 1.15f);
  visual.StartAnimation(L"Scale", pop);
  auto fade = c.CreateExpressionAnimation(L"alpha * Lerp(start, 1.0, Min(s.Progress / 0.6, 1.0))");
  fade.SetReferenceParameter(L"s", state);
  fade.SetScalarParameter(L"start", copy ? .4f : .3f);
  fade.SetScalarParameter(L"alpha", float(a.color & 255) / 255);
  visual.StartAnimation(L"Opacity", fade);
  auto clock = c.CreateScalarKeyFrameAnimation();
  clock.InsertKeyFrame(0, 0);
  clock.InsertKeyFrame(1, 1, c.CreateCubicBezierEasingFunction({0, 0}, {.58f, 1}));
  clock.Duration(Windows::Foundation::TimeSpan(std::llround(a.duration * 10000000)));
  state.StartAnimation(L"Progress", clock);
  auto controller = state.TryGetAnimationController(L"Progress");
  if (!controller) throw hresult_error(E_UNEXPECTED);
  controller.Progress(phase);
}

ShapeVisual createDrawing(const Compositor& compositor, const Appearance& a, float phase) {
  auto visual = compositor.CreateShapeVisual();
  visual.Size({a.width, a.height});
  visual.CenterPoint({a.width / 2, a.height / 2, 0});
  if (a.kind == Kind::Copied || a.kind == Kind::Checked || a.kind == Kind::CheckedCircle) {
    drawCheck(compositor, visual, a, phase);
  } else if (a.kind == Kind::Head) {
    auto ellipse = compositor.CreateEllipseGeometry();
    ellipse.Center({a.width / 2, a.height / 2});
    ellipse.Radius(ellipse.Center());
    auto head = compositor.CreateSpriteShape(ellipse);
    head.FillBrush(compositor.CreateColorBrush(unpack(a.color)));
    visual.Shapes().Append(head);
    auto ease = compositor.CreateCubicBezierEasingFunction({.42f, 0}, {.58f, 1});
    auto fade = compositor.CreateScalarKeyFrameAnimation();
    fade.InsertKeyFrame(0, .55f, ease);
    fade.InsertKeyFrame(.5f, 1, ease);
    fade.InsertKeyFrame(1, .55f, ease);
    auto scale = compositor.CreateVector3KeyFrameAnimation();
    scale.InsertKeyFrame(0, {.82f, .82f, 1}, ease);
    scale.InsertKeyFrame(.5f, {1.12f, 1.12f, 1}, ease);
    scale.InsertKeyFrame(1, {.82f, .82f, 1}, ease);
    repeat(fade, a.duration);
    repeat(scale, a.duration);
    visual.StartAnimation(L"Opacity", fade);
    visual.StartAnimation(L"Scale", scale);
    for (auto property : {L"Scale", L"Opacity"}) {
      auto controller = visual.TryGetAnimationController(property);
      if (!controller) throw hresult_error(E_UNEXPECTED);
      controller.Progress(phase);
    }
  } else {
    if (a.kind == Kind::Loader) {
      // i-loader sweeps clockwise from three o'clock, with a dot in the open quadrant.
      addArc(compositor, visual, a, a.color, 0, .75f, 0);
      const float unit = a.width / 24;
      auto dot = compositor.CreateEllipseGeometry();
      dot.Center({18.35f * unit, 5.65f * unit});
      dot.Radius({2 * unit, 2 * unit});
      auto shape = compositor.CreateSpriteShape(dot);
      shape.FillBrush(compositor.CreateColorBrush(unpack(a.color)));
      visual.Shapes().Append(shape);
    } else {
      float offset = a.top ? .75f : 0.f;
      addArc(compositor, visual, a, a.color, .125f, .875f, offset);
      addArc(compositor, visual, a, a.accent, 0, .25f, a.top ? .625f : .875f);
    }
    auto spin = compositor.CreateScalarKeyFrameAnimation();
    auto linear = compositor.CreateLinearEasingFunction();
    spin.InsertKeyFrame(0, 360 * phase, linear);
    spin.InsertKeyFrame(1, 360 * (1 + phase), linear);
    repeat(spin, a.duration);
    visual.StartAnimation(L"RotationAngleInDegrees", spin);
  }
  return visual;
}

// Each target is owned by one Electron main window on its UI thread.
struct WindowScene {
  HWND hwnd;
  Compositor compositor;
  DesktopWindowTarget target{nullptr};
  ContainerVisual root{nullptr};
  std::map<int64_t, Drawing> drawings;
  CompositionDrawingSurface atlas{nullptr};

  explicit WindowScene(HWND handle) : hwnd(handle) {
    auto interop = compositor.as<DesktopInterop>();
    check_hresult(interop->CreateDesktopWindowTarget(hwnd, TRUE,
        reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(put_abi(target))));
    root = compositor.CreateContainerVisual();
    target.Root(root);
  }

  bool update(const JsonArray& items, const std::wstring& sprite, bool retainAtlas) {
    auto children = root.Children();
    std::set<int64_t> seen;
    bool hasGravity = false, atlasAvailable = true;
    for (const auto& entry : items) {
      auto item = entry.GetObject();
      auto name = item.GetNamedString(L"kind");
      Kind kind;
      if (name == L"ring") kind = Kind::Ring;
      else if (name == L"loader") kind = Kind::Loader;
      else if (name == L"head") kind = Kind::Head;
      else if (name == L"gravity") kind = Kind::Gravity;
      else if (name == L"copied") kind = Kind::Copied;
      else if (name == L"checked") kind = Kind::Checked;
      else if (name == L"checked-circle") kind = Kind::CheckedCircle;
      else throw hresult_invalid_argument();
      double size = item.GetNamedNumber(L"size");
      Appearance a{kind, float(size), float(item.GetNamedNumber(L"height", size)),
        float(item.GetNamedNumber(L"stroke")), item.GetNamedNumber(L"duration"),
        uint32_t(item.GetNamedNumber(L"color")), uint32_t(item.GetNamedNumber(L"accent")),
        item.GetNamedBoolean(L"top")};
      auto id = int64_t(item.GetNamedNumber(L"id"));
      if (kind == Kind::Gravity) {
        hasGravity = true;
        a.variant = item.GetNamedString(L"variant");
        a.dark = item.GetNamedBoolean(L"dark");
      }
      auto previous = drawings.find(id);
      if (previous == drawings.end() || previous->second.appearance != a) {
        const float phase = float(item.GetNamedNumber(L"phase"));
        Visual visual{nullptr};
        if (kind == Kind::Gravity) {
          if (!atlasAvailable) continue;
          try {
            if (!atlas) atlas = gravity::load(compositor, sprite);
            visual = gravity::draw(compositor, atlas, a.width, a.variant, a.dark, a.duration, phase);
          } catch (const hresult_error&) {
            // A missing image or unsupported upload device only returns the thinking mark to the page.
            atlasAvailable = false;
            continue;
          }
        } else visual = createDrawing(compositor, a, phase);
        if (previous != drawings.end()) children.Remove(previous->second.visual);
        children.InsertAtTop(visual);
        previous = drawings.insert_or_assign(id, Drawing{a, visual}).first;
      }
      seen.insert(id);
      previous->second.visual.Offset({float(item.GetNamedNumber(L"x")),
                                     float(item.GetNamedNumber(L"y")), 0});
    }
    for (auto it = drawings.begin(); it != drawings.end();) {
      if (seen.contains(it->first)) ++it;
      else {
        children.Remove(it->second.visual);
        it = drawings.erase(it);
      }
    }
    if ((!retainAtlas && !hasGravity) || !atlasAvailable) atlas = nullptr;
    return atlasAvailable;
  }
};

struct Host {
  Windows::System::DispatcherQueueController queue{nullptr};
  std::unique_ptr<WindowScene> scene;

  void release(HWND hwnd) {
    if (scene && scene->hwnd == hwnd) scene.reset();
  }

  bool update(HWND hwnd, const std::u16string& json, const std::wstring& sprite, bool retainAtlas) {
    if (json == u"[]") {
      if (scene && scene->hwnd == hwnd) {
        scene->root.Children().RemoveAll();
        scene->drawings.clear();
        if (!retainAtlas) scene->atlas = nullptr;
      }
      return true;
    }
    if (GetWindowThreadProcessId(hwnd, nullptr) != GetCurrentThreadId()) throw hresult_invalid_argument();
    auto items = JsonArray::Parse(std::wstring_view(reinterpret_cast<const wchar_t*>(json.data()), json.size()));
    if (items.Size() > 64) throw hresult_invalid_argument();
    if (!scene || scene->hwnd != hwnd) {
      scene.reset();
      if (!Windows::System::DispatcherQueue::GetForCurrentThread()) {
        DispatcherQueueOptions options{sizeof(options), DQTYPE_THREAD_CURRENT, DQTAT_COM_NONE};
        check_hresult(CreateDispatcherQueueController(options,
            reinterpret_cast<ABI::Windows::System::IDispatcherQueueController**>(put_abi(queue))));
      }
      scene = std::make_unique<WindowScene>(hwnd);
    }
    return scene->update(items, sprite, retainAtlas);
  }
};

napi_value call(napi_env env, napi_callback_info info, bool release) {
  napi_value args[4], result;
  size_t argc = 4, length = 0;
  void *bytes = nullptr, *data = nullptr;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, &data) != napi_ok ||
      (release ? argc != 1 : argc < 3) ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length != sizeof(HWND)) {
    napi_throw_type_error(env, nullptr, "Expected an Electron window handle");
    return nullptr;
  }
  HWND hwnd;
  std::memcpy(&hwnd, bytes, sizeof(hwnd));
  auto& host = *static_cast<Host*>(data);
  try {
    if (release) host.release(hwnd);
    else {
      if (napi_get_value_string_utf16(env, args[1], nullptr, 0, &length) != napi_ok || length > 65536)
        throw hresult_invalid_argument();
      std::u16string json(length + 1, 0);
      if (napi_get_value_string_utf16(env, args[1], json.data(), json.size(), &length) != napi_ok)
        throw hresult_invalid_argument();
      json.resize(length);
      if (napi_get_value_string_utf16(env, args[2], nullptr, 0, &length) != napi_ok || length > 32767)
        throw hresult_invalid_argument();
      std::u16string path(length + 1, 0);
      if (napi_get_value_string_utf16(env, args[2], path.data(), path.size(), &length) != napi_ok)
        throw hresult_invalid_argument();
      bool retainAtlas = false;
      if (argc == 4 && napi_get_value_bool(env, args[3], &retainAtlas) != napi_ok)
        throw hresult_invalid_argument();
      if (!host.update(hwnd, json, {reinterpret_cast<const wchar_t*>(path.data()), length}, retainAtlas)) {
        napi_create_string_utf8(env, "gravity", NAPI_AUTO_LENGTH, &result);
        return result;
      }
    }
    napi_get_boolean(env, true, &result);
  } catch (...) {
    // Drop previously accepted visuals too: the renderer resumes CSS for the entire scene.
    host.release(hwnd);
    napi_get_boolean(env, false, &result);
  }
  return result;
}

napi_value update(napi_env env, napi_callback_info info) { return call(env, info, false); }
napi_value release(napi_env env, napi_callback_info info) { return call(env, info, true); }
} // namespace

NAPI_MODULE_INIT() {
  auto host = std::make_unique<Host>();
  if (napi_add_env_cleanup_hook(env, [](void* data) { delete static_cast<Host*>(data); }, host.get()) != napi_ok)
    return nullptr;
  auto* data = host.release();
  napi_property_descriptor functions[] = {
      {"update", nullptr, update, nullptr, nullptr, nullptr, napi_default, data},
      {"release", nullptr, release, nullptr, nullptr, nullptr, napi_default, data}};
  if (napi_define_properties(env, exports, 2, functions) != napi_ok) return nullptr;
  return exports;
}
