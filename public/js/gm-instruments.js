/**
 * Astra Score Studio — 开源 GM SoundFont（FluidR3Mono_GM.sf3 / GeneralUser-GS.sf2 等）分类乐器库
 * 供主舞台状态栏「延音踏板」后的实时乐器选择器与混音抽屉共用。
 */
export const GM_INSTRUMENT_GROUPS = [
  {
    group: "键盘与钟琴",
    items: [
      { program: 0, name: "音乐会三角钢琴", en: "Acoustic Grand Piano" },
      { program: 1, name: "明亮原声钢琴", en: "Bright Acoustic Piano" },
      { program: 2, name: "电大钢琴", en: "Electric Grand Piano" },
      { program: 3, name: "酒馆钢琴", en: "Honky-Tonk Piano" },
      { program: 4, name: "经典电钢琴", en: "Electric Piano 1" },
      { program: 5, name: "FM 电钢琴", en: "Electric Piano 2" },
      { program: 6, name: "羽管键琴", en: "Harpsichord" },
      { program: 7, name: "击弦古钢琴", en: "Clavinet" },
      { program: 8, name: "钢片琴", en: "Celesta" },
      { program: 9, name: "钟琴", en: "Glockenspiel" },
      { program: 10, name: "音乐盒", en: "Music Box" },
      { program: 11, name: "颤音琴", en: "Vibraphone" },
      { program: 12, name: "马林巴", en: "Marimba" },
      { program: 13, name: "木琴", en: "Xylophone" },
      { program: 14, name: "管钟", en: "Tubular Bells" },
      { program: 15, name: "扬琴", en: "Dulcimer" },
      { program: 16, name: "拉杆风琴", en: "Drawbar Organ" },
      { program: 19, name: "教堂管风琴", en: "Church Organ" },
      { program: 21, name: "手风琴", en: "Accordion" },
      { program: 22, name: "口琴", en: "Harmonica" },
      { program: 23, name: "探戈手风琴", en: "Tango Accordion" },
    ],
  },
  {
    group: "弦乐与竖琴",
    items: [
      { program: 40, name: "小提琴", en: "Violin" },
      { program: 41, name: "中提琴", en: "Viola" },
      { program: 42, name: "大提琴", en: "Cello" },
      { program: 43, name: "低音大提琴", en: "Contrabass" },
      { program: 44, name: "弦乐震音", en: "Tremolo Strings" },
      { program: 45, name: "弦乐拨奏", en: "Pizzicato Strings" },
      { program: 46, name: "交响竖琴", en: "Orchestral Harp" },
      { program: 47, name: "定音鼓", en: "Timpani" },
      { program: 48, name: "弦乐合奏", en: "String Ensemble 1" },
      { program: 49, name: "慢起弦乐合奏", en: "String Ensemble 2" },
    ],
  },
  {
    group: "吉他与贝斯",
    items: [
      { program: 24, name: "尼龙弦古典吉他", en: "Nylon Acoustic Guitar" },
      { program: 25, name: "钢弦木吉他", en: "Steel Acoustic Guitar" },
      { program: 26, name: "爵士电吉他", en: "Jazz Electric Guitar" },
      { program: 27, name: "清音电吉他", en: "Clean Electric Guitar" },
      { program: 28, name: "闷音电吉他", en: "Muted Electric Guitar" },
      { program: 29, name: "过载电吉他", en: "Overdriven Guitar" },
      { program: 30, name: "失真电吉他", en: "Distortion Guitar" },
      { program: 32, name: "原声低音提琴", en: "Acoustic Bass" },
      { program: 33, name: "指弹电贝斯", en: "Finger Electric Bass" },
      { program: 34, name: "拨片电贝斯", en: "Pick Electric Bass" },
      { program: 35, name: "无品贝斯", en: "Fretless Bass" },
      { program: 36, name: "击弦贝斯", en: "Slap Bass 1" },
    ],
  },
  {
    group: "木管与吹奏",
    items: [
      { program: 73, name: "长笛", en: "Flute" },
      { program: 72, name: "短笛", en: "Piccolo" },
      { program: 71, name: "单簧管", en: "Clarinet" },
      { program: 68, name: "双簧管", en: "Oboe" },
      { program: 69, name: "英国管", en: "English Horn" },
      { program: 70, name: "巴松管", en: "Bassoon" },
      { program: 64, name: "高音萨克斯", en: "Soprano Sax" },
      { program: 65, name: "中音萨克斯", en: "Alto Sax" },
      { program: 66, name: "次中音萨克斯", en: "Tenor Sax" },
      { program: 74, name: "竖笛", en: "Recorder" },
      { program: 75, name: "排箫", en: "Pan Flute" },
      { program: 77, name: "尺八", en: "Shakuhachi" },
      { program: 79, name: "陶笛", en: "Ocarina" },
    ],
  },
  {
    group: "铜管与人声",
    items: [
      { program: 56, name: "小号", en: "Trumpet" },
      { program: 57, name: "长号", en: "Trombone" },
      { program: 58, name: "大号", en: "Tuba" },
      { program: 59, name: "弱音小号", en: "Muted Trumpet" },
      { program: 60, name: "圆号", en: "French Horn" },
      { program: 61, name: "铜管合奏", en: "Brass Section" },
      { program: 52, name: "人声合唱 (Ah)", en: "Choir Aahs" },
      { program: 53, name: "人声哼鸣 (Ooh)", en: "Voice Oohs" },
    ],
  },
  {
    group: "民族与合成特色",
    items: [
      { program: 107, name: "日本筝 (Koto)", en: "Koto" },
      { program: 106, name: "三味线", en: "Shamisen" },
      { program: 108, name: "卡林巴拇指琴", en: "Kalimba" },
      { program: 104, name: "西塔琴", en: "Sitar" },
      { program: 105, name: "班卓琴", en: "Banjo" },
      { program: 109, name: "风笛", en: "Bagpipe" },
      { program: 110, name: "民族提琴 / 二胡感", en: "Fiddle" },
      { program: 114, name: "钢鼓", en: "Steel Drums" },
      { program: 80, name: "方波主音", en: "Square Lead" },
      { program: 89, name: "温暖合成铺底", en: "Warm Pad" },
      { program: 98, name: "水晶钟声", en: "Crystal" },
    ],
  },
  {
    group: "打击乐",
    items: [
      { program: 0, isPercussion: true, name: "标准爵士鼓组 (Ch 10)", en: "Standard Drum Kit" },
    ],
  },
];

export function findGmInstrument(program, isPercussion = false) {
  for (const g of GM_INSTRUMENT_GROUPS) {
    for (const item of g.items) {
      if (Boolean(item.isPercussion) === Boolean(isPercussion) && item.program === Number(program)) {
        return item;
      }
    }
  }
  return null;
}
