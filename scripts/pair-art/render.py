# 添加页的 3D 素材。三张图各跑一次(Blender 5.1,Cycles + OptiX),出 PNG 后缩成 WebP:
#   blender -b --factory-startup -P render.py -- qr
#   blender -b --factory-startup -P render.py -- code
#   blender -b --factory-startup -P render.py -- devices w=1520 h=800
# devices 还会写 out_devices.json:两块屏幕四个角在图里的归一化坐标,页面按它把 HTML 贴上去。
# 任何 opt("名字", 默认值) 都能在命令行用 名字=值 覆盖。
from math import radians, sin, cos
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ASSET = argv[0] if argv else "qr"
OPT = dict(a.split("=", 1) for a in argv[1:])
def opt(key, default):
    return type(default)(OPT[key]) if key in OPT else default

QR = """111111100001101111111
100000100101001000001
101110100100101011101
101110100001001011101
101110101101001011101
100000100110101000001
111111101010101111111
000000001111000000000
001100111100111010000
100100011001110101110
100001100010111001111
111110001000011111011
011100101100000100110
000000001011001101000
111111101011111001110
100000100110010111110
101110100101011001011
101110101000111110110
101110101111110001100
100000100001010100100
111111100101111000110""".split()  # 真码:内容是 "DSH TETHER",版本 1-H

# ---------- 场景 ----------
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
prefs = bpy.context.preferences.addons["cycles"].preferences
try:
    prefs.compute_device_type = "OPTIX"
    prefs.get_devices()
    for d in prefs.devices:
        d.use = d.type == "OPTIX"
    scene.cycles.device = "GPU"
except Exception as e:
    print("GPU unavailable, CPU:", e)
scene.cycles.samples = opt("samples", 256)
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.render.resolution_x = opt("w", 1200)
scene.render.resolution_y = opt("h", 800)
scene.render.resolution_percentage = 100
scene.view_settings.view_transform = opt("view", "Standard")
try:
    scene.view_settings.look = opt("look", "None")
except Exception as e:
    print("look:", e)
scene.view_settings.exposure = opt("exposure", 0.0)

def collection_link(obj):
    scene.collection.objects.link(obj)
    return obj

def principled(name, color, rough, coat=0.0, coat_rough=0.05, metallic=0.0, transmission=0.0, ior=1.45, emission=None, strength=0.0):
    mat = bpy.data.materials.new(name)
    try:
        mat.use_nodes = True
    except Exception:
        pass
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    ins = bsdf.inputs
    ins["Base Color"].default_value = (*color, 1)
    ins["Roughness"].default_value = rough
    ins["Metallic"].default_value = metallic
    ins["IOR"].default_value = ior
    ins["Coat Weight"].default_value = coat
    ins["Coat Roughness"].default_value = coat_rough
    ins["Transmission Weight"].default_value = transmission
    if emission is not None:
        ins["Emission Color"].default_value = (*emission, 1)
        ins["Emission Strength"].default_value = strength
    return mat

def finish(obj, bevel=0.0, segments=3, angle=40.0, material=None):
    """平滑着色 + 按角度倒角 + 面积加权法线:大平面保持平,棱边带一圈高光"""
    for p in obj.data.polygons:
        p.use_smooth = True
    if bevel > 0:
        m = obj.modifiers.new("bevel", "BEVEL")
        m.width = bevel
        m.segments = segments
        m.limit_method = "ANGLE"
        m.angle_limit = radians(angle)
        m.harden_normals = False
    w = obj.modifiers.new("wn", "WEIGHTED_NORMAL")
    w.keep_sharp = False
    w.weight = 80
    if material is not None:
        obj.data.materials.append(material)
    return obj

def rounded_rect_points(w, h, r, seg=10):
    pts = []
    for cx, cy, a0 in ((w / 2 - r, h / 2 - r, 0), (-w / 2 + r, h / 2 - r, 90), (-w / 2 + r, -h / 2 + r, 180), (w / 2 - r, -h / 2 + r, 270)):
        for i in range(seg + 1):
            a = radians(a0 + 90 * i / seg)
            pts.append((cx + r * cos(a), cy + r * sin(a)))
    return pts

def slab(name, w, h, r, z0, z1, seg=10):
    """圆角矩形板:底面 z0 顶面 z1"""
    bm = bmesh.new()
    verts = [bm.verts.new((x, y, z0)) for x, y in rounded_rect_points(w, h, r, seg)]
    face = bm.faces.new(verts)
    ext = bmesh.ops.extrude_face_region(bm, geom=[face])
    bmesh.ops.translate(bm, vec=(0, 0, z1 - z0), verts=[v for v in ext["geom"] if isinstance(v, bmesh.types.BMVert)])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    return collection_link(bpy.data.objects.new(name, mesh))

def boxes(name, items, rings=()):
    """一批长方体(外加方环)合成一个网格。items: (cx, cy, sx, sy, z0, z1);rings: (cx, cy, 外半宽, 内半宽, z0, z1)"""
    bm = bmesh.new()
    for cx, cy, a, b, z0, z1 in rings:
        sq = lambda h, z: [bm.verts.new((cx + dx * h, cy + dy * h, z)) for dx, dy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
        ob, ot, ib, it = sq(a, z0), sq(a, z1), sq(b, z0), sq(b, z1)
        for i in range(4):
            j = (i + 1) % 4
            bm.faces.new((ot[i], ot[j], it[j], it[i]))
            bm.faces.new((ob[j], ob[i], ib[i], ib[j]))
            bm.faces.new((ob[i], ob[j], ot[j], ot[i]))
            bm.faces.new((ib[j], ib[i], it[i], it[j]))
    for cx, cy, sx, sy, z0, z1 in items:
        vs = [bm.verts.new((cx + dx * sx / 2, cy + dy * sy / 2, z)) for z in (z0, z1) for dx, dy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
        b, t = vs[:4], vs[4:]
        bm.faces.new(b[::-1])
        bm.faces.new(t)
        for i in range(4):
            j = (i + 1) % 4
            bm.faces.new((b[i], b[j], t[j], t[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    return collection_link(bpy.data.objects.new(name, mesh))

def area_light(name, loc, target, power, size, color=(1, 1, 1)):
    light = bpy.data.lights.new(name, "AREA")
    light.energy = power
    light.size = size
    light.color = color
    obj = collection_link(bpy.data.objects.new(name, light))
    obj.location = loc
    obj.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    obj.visible_camera = False   # 面光源默认会被相机拍到,透明背景上就是一块白
    return obj

def sun_light(name, loc, target, strength, angle):
    light = bpy.data.lights.new(name, "SUN")
    light.energy = strength
    light.angle = radians(angle)
    obj = collection_link(bpy.data.objects.new(name, light))
    obj.location = loc
    obj.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return obj

def world(strength, hdri="studio.exr", rot=0.0):
    w = bpy.data.worlds.new("world")
    scene.world = w
    try:
        w.use_nodes = True
    except Exception:
        pass
    nt = w.node_tree
    bg = next(n for n in nt.nodes if n.type == "BACKGROUND")
    bg.inputs["Strength"].default_value = strength
    path = os.path.join(bpy.utils.system_resource("DATAFILES"), "studiolights", "world", hdri)
    env = nt.nodes.new("ShaderNodeTexEnvironment")
    env.image = bpy.data.images.load(path)
    mapping = nt.nodes.new("ShaderNodeMapping")
    coord = nt.nodes.new("ShaderNodeTexCoord")
    mapping.inputs["Rotation"].default_value = (0, 0, radians(rot))
    nt.links.new(coord.outputs["Generated"], mapping.inputs["Vector"])
    nt.links.new(mapping.outputs["Vector"], env.inputs["Vector"])
    sat = nt.nodes.new("ShaderNodeHueSaturation")
    sat.inputs["Saturation"].default_value = 0.0
    nt.links.new(env.outputs["Color"], sat.inputs["Color"])
    nt.links.new(sat.outputs["Color"], bg.inputs["Color"])

def camera(dist, az, el, target, lens, focus, fstop):
    """az:从 -Y 往 -X 转的角度;el:仰角。focus 是世界坐标里的对焦点"""
    cam = bpy.data.cameras.new("cam")
    cam.lens = lens
    obj = collection_link(bpy.data.objects.new("cam", cam))
    t = Vector(target)
    obj.location = t + Vector((-dist * cos(radians(el)) * sin(radians(az)), -dist * cos(radians(el)) * cos(radians(az)), dist * sin(radians(el))))
    obj.rotation_euler = (t - obj.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = obj
    if fstop > 0:
        cam.dof.use_dof = True
        view = (t - obj.location).normalized()
        cam.dof.focus_distance = (Vector(focus) - obj.location).dot(view)
        cam.dof.aperture_fstop = fstop
    return obj

def ground(z, size=40):
    obj = boxes("ground", [(0, 0, size, size, z - 0.01, z)])
    obj.is_shadow_catcher = True
    return obj

PLATE = opt("plate", "white")
if PLATE == "glass":
    # 磨砂玻璃底板:透明背景下它也是透的,压在什么颜色的卡片上就带什么颜色
    scene.cycles.film_transparent_glass = True
    scene.cycles.film_transparent_roughness = 0.9
    WHITE = principled("glass", (0.96, 0.97, 0.98), opt("grough", 0.32), transmission=1.0, ior=1.47, coat=0.2, coat_rough=0.08)
else:
    WHITE = principled("white", (0.86, 0.86, 0.87), 0.36, coat=0.35, coat_rough=0.14)
BLACK = principled("black", (0.012, 0.012, 0.014), opt("brough", 0.26), coat=opt("bcoat", 0.8), coat_rough=0.06)
INK = principled("ink", (0.95, 0.95, 0.95), 0.5, emission=(1, 1, 1), strength=opt("ink", 0.55))

def lights():
    """影子只让正上方那盏大柔光来投,贴着物件脚下一圈;侧前方的主光和逆光只管高光,不投影 ——
    不然远处会拖出两条淡影,压在卡片上像脏了一块"""
    world(opt("world", 0.42), rot=opt("wrot", 40.0))
    area_light("top", (0.3, 0.2, 5.0), (0, 0, 0), opt("top", 165.0), 5.0)
    no_shadow(area_light("key", (-2.6, -2.2, 4.2), (0, 0, 0), opt("key", 95.0), 3.2))
    no_shadow(sun_light("rim", (2.4, 3.2, 1.6), (0, 0, 0.1), opt("rim", 1.6), 28.0))

def no_shadow(obj):
    try:
        obj.data.use_shadow = False
    except Exception as e:
        print("use_shadow:", e)
    return obj

# ---------- 物件 ----------
def build_qr():
    n = len(QR)
    # 顺时针转 90°:三个定位角落在右上、右下、左上,空的那个角朝左(卡片上那边是文字,本来就要化掉)
    grid = ["".join(QR[n - 1 - c][r] for c in range(n)) for r in range(n)]
    cell = 1.0 / n
    gap = opt("gap", 0.12)            # 模块之间留的缝,占格宽的比例
    height = opt("height", 0.05)
    plate_t = 0.07
    lift = opt("lift", 0.0)
    plate = slab("plate", 1.24, 1.24, 0.17, lift, lift + plate_t, seg=14)
    finish(plate, bevel=0.016, segments=4, material=WHITE)
    z0, z1 = lift + plate_t - 0.002, lift + plate_t + height
    g = cell * gap / 2
    items, rings = [], []
    # 三个定位角做成整块:一圈方环 + 中间一块,比一粒粒小方块更像「二维码」
    for fc, fr in ((3, 3), (17, 3), (17, 17)):
        fx, fy = -0.5 + (fc + 0.5) * cell, 0.5 - (fr + 0.5) * cell
        rings.append((fx, fy, 3.5 * cell - g, 2.5 * cell + g, z0, z1))
        items.append((fx, fy, 3 * cell - 2 * g, 3 * cell - 2 * g, z0, z1))
    in_finder = lambda r, c: (r < 7 and c < 7) or (r < 7 and c > 13) or (r > 13 and c > 13)
    for r, row in enumerate(grid):
        for c, ch in enumerate(row):
            if ch == "1" and not in_finder(r, c):
                x = -0.5 + (c + 0.5) * cell
                y = 0.5 - (r + 0.5) * cell
                s = cell * (1 - gap)
                items.append((x, y, s, s, z0, z1))
    mods = boxes("modules", items, rings)
    finish(mods, bevel=opt("mbevel", 0.0055), segments=3, material=BLACK)
    ground(0.0)
    lights()
    camera(opt("dist", 3.75), opt("az", -34.0), opt("el", 46.0), (0, 0, lift + 0.03), opt("lens", 70.0),
           (opt("fx", 0.20), opt("fy", -0.22), lift + plate_t + height), opt("fstop", 0.62))

def build_code():
    digits = opt("digits", "482916")
    kw, kd, kgap, kh = 0.30, 0.36, 0.055, opt("height", 0.085)
    plate_t = 0.07
    total = len(digits) * kw + (len(digits) - 1) * kgap
    plate = slab("plate", total + 0.20, kd + 0.20, 0.17, 0.0, plate_t, seg=14)
    finish(plate, bevel=0.016, segments=4, material=WHITE)
    font = bpy.data.fonts.load(opt("font", r"C:\Windows\Fonts\bahnschrift.ttf"))
    for i, ch in enumerate(digits):
        x = -total / 2 + kw / 2 + i * (kw + kgap)
        key = slab("key" + str(i), kw, kd, 0.07, plate_t - 0.002, plate_t + kh, seg=8)
        key.location.x = x
        finish(key, bevel=0.014, segments=4, material=BLACK)
        cu = bpy.data.curves.new("d" + str(i), "FONT")
        cu.body = ch
        cu.font = font
        cu.size = 0.27
        cu.align_x = "CENTER"
        cu.align_y = "CENTER"
        cu.extrude = 0.003
        cu.offset = opt("fat", 0.006)
        t = collection_link(bpy.data.objects.new("d" + str(i), cu))
        t.location = (x, -0.004, plate_t + kh + 0.0035)
        cu.materials.append(INK)
    ground(0.0)
    lights()
    camera(opt("dist", 4.3), opt("az", -40.0), opt("el", 40.0), (opt("tx", 0.34), opt("ty", 0.0), 0.05), opt("lens", 70.0),
           (opt("fx", 0.62), opt("fy", -0.05), plate_t + kh), opt("fstop", 0.75))

def build_devices():
    """头部用的手机和显示器。屏幕是黑玻璃,内容由页面上的 HTML 按四角坐标贴上去"""
    from bpy_extras.object_utils import world_to_camera_view
    show = opt("show", "all")
    glass = principled("screen", (0.006, 0.006, 0.008), 0.07, coat=1.0, coat_rough=0.02)
    quads = {}

    def device(name, parts, loc, yaw, pitch):
        root = collection_link(bpy.data.objects.new(name, None))
        root.location = loc
        root.rotation_euler = (radians(pitch), 0, radians(yaw))
        for p in parts:
            p.parent = root
            p.hide_render = show not in ("all", name)
        return root

    def upright(obj, z):
        """slab 是躺着建的(厚度沿 Z);立起来:厚度朝 -Y(相机那边),高度沿 Z"""
        obj.rotation_euler = (radians(90), 0, 0)
        obj.location = (0, 0, z)
        return obj

    # 显示器:屏 2.6 x 1.62,下面一根脖子一块底座
    mw, mh, mt = 2.6, 1.62, 0.10
    body = upright(finish(slab("mon_body", mw, mh, 0.085, -mt, 0, seg=10), bevel=0.012, segments=3, material=WHITE), 0.62 + mh / 2)
    scr = upright(finish(slab("mon_scr", mw - 0.11, mh - 0.11, 0.045, 0, 0.004, seg=8), bevel=0.0, material=glass), 0.62 + mh / 2)
    neck = upright(finish(slab("mon_neck", 0.30, 0.74, 0.05, -0.10, -0.03, seg=6), bevel=0.01, segments=3, material=WHITE), 0.36)
    neck.location.y = 0.10
    base = finish(slab("mon_base", 1.15, 0.56, 0.22, 0, 0.05, seg=12), bevel=0.012, segments=3, material=WHITE)
    base.location = (0, 0.12, 0)
    mon = device("mon", [body, scr, neck, base], (opt("mx", 0.66), 0, 0), opt("myaw", -21.0), 0.0)
    # 手机:悬着,朝里转一点、往后仰一点
    pw, ph, pt = 0.80, 1.66, 0.085
    pbody = upright(finish(slab("ph_body", pw, ph, 0.15, -pt, 0, seg=12), bevel=0.014, segments=3, material=WHITE), 0)
    pscr = upright(finish(slab("ph_scr", pw - 0.07, ph - 0.07, 0.118, 0, 0.004, seg=10), bevel=0.0, material=glass), 0)
    phone = device("phone", [pbody, pscr], (opt("px", -1.22), opt("py", -1.2), opt("pz", 1.22)), opt("pyaw", 30.0), opt("ppitch", -7.0))

    world(opt("world", 0.28), rot=opt("wrot", 200.0))
    area_light("key", (-3.2, -5.5, 4.6), (0, 0, 1.1), opt("key", 190.0), 4.0)
    area_light("side", (4.6, -1.5, 2.2), (0.6, 0, 1.2), opt("side", 50.0), 2.5)
    sun_light("rim", (-2.0, 4.0, 3.0), (0, 0, 1.1), opt("rim", 1.4), 20.0)
    cam = camera(opt("dist", 10.8), opt("az", -2.0), opt("el", 9.0), (opt("tx", 0.05), 0, opt("tz", 1.17)), opt("lens", 80.0), (0, 0, 1), 0)

    bpy.context.view_layer.update()
    def quad(obj, w, h, z):
        out = []
        for x, y in ((-w / 2, h / 2), (w / 2, h / 2), (w / 2, -h / 2), (-w / 2, -h / 2)):   # 左上 右上 右下 左下
            v = world_to_camera_view(scene, cam, obj.matrix_world @ Vector((x, y, z)))
            out.append([round(v.x, 5), round(1 - v.y, 5)])
        return out
    quads["mon"] = quad(scr, mw - 0.11, mh - 0.11, 0.004)
    quads["phone"] = quad(pscr, pw - 0.07, ph - 0.07, 0.004)
    quads["size"] = [scene.render.resolution_x, scene.render.resolution_y]
    with open(os.path.join(HERE, "out_devices.json"), "w") as f:
        json.dump(quads, f)
    print("QUADS", json.dumps(quads))

BUILD = {"qr": build_qr, "code": build_code, "devices": build_devices}
BUILD[ASSET]()

out = os.path.join(HERE, opt("out", "out_" + ASSET + ".png"))
ims = scene.render.image_settings
try:
    ims.media_type = "IMAGE"
except Exception:
    pass
ims.file_format = "PNG"
ims.color_mode = "RGBA"
scene.render.filepath = out
bpy.ops.render.render(write_still=True)
print("WROTE", out)
