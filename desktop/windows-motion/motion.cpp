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

namespace {
using namespace winrt;
using namespace Windows::UI::Composition;
using Windows::Data::Json::JsonArray;
using Windows::Data::Json::JsonObject;
using Windows::UI::Composition::Desktop::DesktopWindowTarget;
using DesktopInterop = ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop;

enum class Kind { Ring, Loader, Head };

struct Appearance {
  Kind kind;
  float width, height, stroke;
  double duration;
  uint32_t color, accent;
  bool top;
  bool operator==(const Appearance&) const = default;
};

struct Drawing {
  Appearance appearance;
  ShapeVisual visual;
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

ShapeVisual createDrawing(const Compositor& compositor, const Appearance& a, float phase) {
  auto visual = compositor.CreateShapeVisual();
  visual.Size({a.width, a.height});
  visual.CenterPoint({a.width / 2, a.height / 2, 0});
  if (a.kind == Kind::Head) {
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
      // The shared SVG starts at three o'clock and sweeps clockwise through 288 degrees.
      addArc(compositor, visual, a, a.color, 0, .8f, 0);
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

  explicit WindowScene(HWND handle) : hwnd(handle) {
    auto interop = compositor.as<DesktopInterop>();
    check_hresult(interop->CreateDesktopWindowTarget(hwnd, TRUE,
        reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(put_abi(target))));
    root = compositor.CreateContainerVisual();
    target.Root(root);
  }

  void update(const JsonArray& items) {
    auto children = root.Children();
    std::set<int64_t> seen;
    for (const auto& entry : items) {
      auto item = entry.GetObject();
      auto name = item.GetNamedString(L"kind");
      Kind kind;
      if (name == L"ring") kind = Kind::Ring;
      else if (name == L"loader") kind = Kind::Loader;
      else if (name == L"head") kind = Kind::Head;
      else throw hresult_invalid_argument();
      double size = item.GetNamedNumber(L"size");
      Appearance a{kind, float(size), float(item.GetNamedNumber(L"height", size)),
        float(item.GetNamedNumber(L"stroke")), item.GetNamedNumber(L"duration"),
        uint32_t(item.GetNamedNumber(L"color")), uint32_t(item.GetNamedNumber(L"accent")),
        item.GetNamedBoolean(L"top")};
      auto id = int64_t(item.GetNamedNumber(L"id"));
      seen.insert(id);
      auto previous = drawings.find(id);
      if (previous == drawings.end() || previous->second.appearance != a) {
        auto visual = createDrawing(compositor, a, float(item.GetNamedNumber(L"phase")));
        if (previous != drawings.end()) children.Remove(previous->second.visual);
        children.InsertAtTop(visual);
        previous = drawings.insert_or_assign(id, Drawing{a, visual}).first;
      }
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
  }
};

struct Host {
  Windows::System::DispatcherQueueController queue{nullptr};
  std::unique_ptr<WindowScene> scene;

  void release(HWND hwnd) {
    if (scene && scene->hwnd == hwnd) scene.reset();
  }

  void update(HWND hwnd, const std::u16string& json) {
    if (json == u"[]") {
      if (scene && scene->hwnd == hwnd) {
        scene->root.Children().RemoveAll();
        scene->drawings.clear();
      }
      return;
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
    scene->update(items);
  }
};

napi_value call(napi_env env, napi_callback_info info, bool release) {
  napi_value args[2], result;
  size_t argc = 2, length = 0;
  void *bytes = nullptr, *data = nullptr;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, &data) != napi_ok ||
      (release ? argc != 1 : argc < 2) ||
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
      host.update(hwnd, json);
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
