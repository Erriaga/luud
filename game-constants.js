// Constantes compartilhadas do jogo LUUD
// Usado por game-rules.js (servidor) e game.html (cliente)
// Evita divergência entre as implementações

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    // Node.js
    module.exports = factory();
  } else {
    // Browser
    root.LUUD_CONSTANTS = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Caminho principal do tabuleiro (52 casas)
  const MAIN_PATH = [
    [6, 1], [6, 2], [6, 3], [6, 4], [6, 5],
    [5, 6], [4, 6], [3, 6], [2, 6], [1, 6], [0, 6],
    [0, 7],
    [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8],
    [6, 9], [6, 10], [6, 11], [6, 12], [6, 13], [6, 14],
    [7, 14],
    [8, 14], [8, 13], [8, 12], [8, 11], [8, 10], [8, 9],
    [9, 8], [10, 8], [11, 8], [12, 8], [13, 8], [14, 8],
    [14, 7],
    [14, 6], [13, 6], [12, 6], [11, 6], [10, 6], [9, 6],
    [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
    [7, 0],
    [6, 0]
  ];

  // Comprimento do caminho
  const TRACK_LENGTH = 52;

  // Índice inicial de cada cor
  const START_INDEX = {
    RED: 0,
    GREEN: 13,
    YELLOW: 26,
    BLUE: 39
  };

  // Células seguras (estrelas)
  const STAR_CELLS = [
    { r: 6, c: 1 },
    { r: 2, c: 6 },
    { r: 1, c: 8 },
    { r: 6, c: 12 },
    { r: 8, c: 13 },
    { r: 12, c: 8 },
    { r: 13, c: 6 },
    { r: 8, c: 2 }
  ];

  // Cores em sentido horário
  const CLOCKWISE_COLORS = ['RED', 'GREEN', 'YELLOW', 'BLUE'];

  // Nome das cores para exibição
  const COLOR_NAMES = {
    RED: 'Vermelho',
    GREEN: 'Verde',
    YELLOW: 'Amarelo',
    BLUE: 'Azul'
  };

  return {
    MAIN_PATH,
    TRACK_LENGTH,
    START_INDEX,
    STAR_CELLS,
    CLOCKWISE_COLORS,
    COLOR_NAMES
  };
}));
